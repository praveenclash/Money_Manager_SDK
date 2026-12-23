import type { SQLiteDatabase } from 'expo-sqlite';
import type { Category } from '@/db/types';
import { normMerchant } from '@/db/repo';

/** Keyword → default category name. First match wins, so order matters. */
/** Both an EMI / loan word and a kind word must appear (e.g. "two wheeler loan EMI"). */
const EMI = String.raw`(?=[\s\S]*\b(emi|loan|instal?ments?|nach|ecs)\b)`;
const emi = (kind: string) => new RegExp(`^${EMI}(?=[\\s\\S]*\\b(${kind})\\b)`, 'i');

const EXPENSE_KEYWORDS: [RegExp, string][] = [
  // EMI sub-categories first: "mobile" / "bike" words alone would match other categories
  [emi('two[- ]?wheeler|bike|motor ?cycle|scooter|hero fincorp|tvs credit|honda'), 'Bike EMI'],
  [emi('car|four[- ]?wheeler|auto loan|vehicle'), 'Car EMI'],
  [emi('mobile|phone|iphone|smartphone'), 'Mobile EMI'],
  [emi('home loan|housing|hfc|lic hfl|pnb housing'), 'Home Loan'],
  [emi('gold loan|muthoot|manappuram|gold'), 'Gold Loan'],
  [emi('education loan|student loan'), 'Education Loan'],
  [emi('personal loan|pl a/?c|instant loan'), 'Personal Loan'],
  [emi('credit card|card emi|cc emi'), 'Credit Card EMI'],
  [emi('tv|television|fridge|refrigerator|washing machine|laptop|appliance|air conditioner|consumer durable'), 'Appliance EMI'],
  [/\b(chai|tea|coffee|juice|snacks?|bakery|bakes|ccd|starbucks|chaayos)\b/i, 'Tea & Snacks'],
  [/\b(swiggy|zomato|eatsure|restaurant|hotel|biryani|domino|pizza|kfc|mcdonald|burger|cafe|mess|dhaba|food|kitchen|sweets|a2b|saravana bhavan)\b/i, 'Food & Dining'],
  [/\b(bigbasket|blinkit|zepto|instamart|dmart|d mart|jiomart|grocery|groceries|supermarket|kirana|more retail|reliance fresh|nilgiris|vegetables?|fruits?|milk|aavin|provision)\b/i, 'Groceries'],
  [/\b(petrol|diesel|fuel|hpcl|bpcl|iocl|indian oil|bharat petroleum|hp pay|shell|nayara)\b/i, 'Fuel'],
  [/\b(uber|ola|rapido|metro|cmrl|redbus|auto|cab|taxi|parking|fastag|toll|namma yatri)\b/i, 'Transport'],
  [/\b(irctc|makemytrip|goibibo|cleartrip|yatra|indigo|air india|akasa|spicejet|vistara|oyo|airbnb|booking\.com|trip)\b/i, 'Travel'],
  [/\b(netflix|hotstar|jiocinema|prime video|spotify|gaana|youtube premium|sonyliv|zee5|aha)\b/i, 'Subscriptions'],
  [/\b(bookmyshow|pvr|inox|cinema|movie|theatre|games?|steam|playstation)\b/i, 'Entertainment'],
  [/\b(airtel|jio|vodafone|\bvi\b|bsnl|recharge|prepaid|postpaid|dth|tata play|sun direct)\b/i, 'Mobile & DTH'],
  [/\b(electricity|tneb|tangedco|bescom|eb bill|water bill|gas bill|indane|hp gas|bharat gas|broadband|act fibernet|hathway|bill ?pay|bbps|maintenance)\b/i, 'Bills & Utilities'],
  [/\b(amazon|flipkart|myntra|ajio|meesho|nykaa|croma|reliance digital|decathlon|tata cliq|snapdeal|lenskart|ikea|mall|store|mart|shop)\b/i, 'Shopping'],
  [/\b(pharmacy|medical|medicals|hospital|clinic|apollo|medplus|1mg|pharmeasy|netmeds|diagnostic|lab|dental|doctor)\b/i, 'Health'],
  [/\b(school|college|fees|tuition|course|udemy|coursera|byju|unacademy|books?)\b/i, 'Education'],
  [/\b(emi|loan|bajaj fin|nach|ecs|home credit|credit card bill|cc bill)\b/i, 'EMI & Loans'],
  [/\b(rent|nobroker|house owner|landlord)\b/i, 'Rent'],
  [/\b(zerodha|groww|upstox|mutual fund|\bsip\b|kuvera|coin|angel one|paytm money|lic|ppf|nps|smallcase)\b/i, 'Investments'],
  [/\b(salon|saloon|spa|parlour|parlor|barber|naturals|green trends)\b/i, 'Personal Care'],
  [/\b(donation|temple|church|mosque|charity|gift)\b/i, 'Gifts & Donations'],
];

const INCOME_KEYWORDS: [RegExp, string][] = [
  [/\b(salary|sal for|payroll|stipend|wages)\b/i, 'Salary'],
  [/\b(interest|int\.? ?pd|int\.? ?credit)\b/i, 'Interest'],
  [/\b(refund|reversal|reversed|cashback|cash back)\b/i, 'Refund & Cashback'],
  [/\b(swiggy|zomato|amazon|flipkart|uber|ola|rapido|razorpay|payu|cashfree)\b/i, 'Business'],
];

/** Returns a category id for an SMS / imported transaction, or null. */
export async function guessCategory(
  db: SQLiteDatabase,
  categories: Category[],
  kind: 'expense' | 'income',
  merchant: string | undefined,
  body: string,
): Promise<string | null> {
  // 1. user-learned rule
  if (merchant) {
    const rule = await db.getFirstAsync<{ category_id: string }>('SELECT category_id FROM merchant_rules WHERE pattern = ?', [normMerchant(merchant)]);
    if (rule && categories.some((c) => c.id === rule.category_id)) return rule.category_id;
  }
  // 2. keywords on merchant first, then the whole SMS text
  const list = kind === 'expense' ? EXPENSE_KEYWORDS : INCOME_KEYWORDS;
  for (const text of [merchant ?? '', body]) {
    if (!text) continue;
    for (const [re, name] of list) {
      if (re.test(text)) {
        const c = categories.find((x) => x.type === kind && x.name.toLowerCase() === name.toLowerCase());
        if (c) return c.id;
      }
    }
  }
  // 3. fallback
  const fallback = categories.find((x) => x.type === kind && /^(others|other income)$/i.test(x.name));
  return fallback?.id ?? null;
}
