const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const week = 7 * day;

const formats = {
  en: makeFormats('en-GB'),
  zh: makeFormats('zh-CN'),
};

function makeFormats(locale: string) {
  return {
    absolute: new Intl.DateTimeFormat(locale, {
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hourCycle: 'h23', timeZoneName: 'short',
    }),
    relative: new Intl.RelativeTimeFormat(locale),
  };
}

export function messageTime(at: number, now: number, language: keyof typeof formats) {
  const elapsed = now - at;
  const distance = Math.abs(elapsed);
  const { absolute, relative } = formats[language];
  const [unit, size] = distance >= day ? ['day', day] as const
    : distance >= hour ? ['hour', hour] as const
    : ['minute', minute] as const;
  const relativeLabel = distance < minute ? (language === 'zh' ? '刚刚' : 'Just now')
    : relative.format(Math.trunc(-elapsed / size), unit);
  const absoluteLabel = absolute.format(at);
  return distance < week
    ? { label: relativeLabel, alternate: absoluteLabel }
    : { label: absoluteLabel, alternate: relativeLabel };
}
