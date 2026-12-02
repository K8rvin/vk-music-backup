export const PUBLIC_CONFIG = {
  donation: {
    // Заполнить реквизиты и установить true только после подтверждения владельца.
    enabled: true,
    cardNumber: '2204320110423425',
    bank: 'Ozon Банк',
    recipient: '',
  },
} as const;

export const DONATION_NOTICE = 'Добровольный донат не является покупкой и не открывает дополнительные функции.';
