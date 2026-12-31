import React from 'react';
import dayjs from 'dayjs';
import { Chip, ChipRow, SwitchRow } from './ui';
import { DateTimeField } from './finance';

/** Default reminder: a week from now, 10 AM. */
export const defaultLendRemind = () => dayjs().add(7, 'day').hour(10).minute(0).second(0).millisecond(0).valueOf();

const QUICK = [
  { label: 'Tomorrow', add: [1, 'day'] },
  { label: 'In 3 days', add: [3, 'day'] },
  { label: '1 week', add: [7, 'day'] },
  { label: '1 month', add: [1, 'month'] },
] as const;

/** "Remind me to collect" switch, quick picks (10 AM) and the exact date / time. Used by Money reminders and the add form. */
export function LendRemindFields({ remind, remindAt, onChange, repay = false }: { remind: boolean; remindAt: number; onChange: (remind: boolean, remindAt: number) => void; repay?: boolean }) {
  return (
    <>
      <SwitchRow
        icon="bell-ring-outline"
        title={repay ? 'Remind me to repay' : 'Remind me to collect'}
        subtitle={remind ? dayjs(remindAt).format('ddd, D MMM · h:mm A') : 'No reminder'}
        value={remind}
        onChange={(v) => onChange(v, remindAt)}
      />
      {remind ? (
        <>
          <ChipRow>
            {QUICK.map((o) => {
              const at = dayjs().add(o.add[0], o.add[1]).hour(10).minute(0).second(0).millisecond(0).valueOf();
              return <Chip key={o.label} label={o.label} selected={dayjs(remindAt).isSame(at, 'day')} onPress={() => onChange(true, at)} />;
            })}
          </ChipRow>
          <DateTimeField label="Remind on" value={remindAt} onChange={(ms) => onChange(true, ms)} />
        </>
      ) : null}
    </>
  );
}
