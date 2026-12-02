export class UserFacingError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class VkAuthRequiredError extends UserFacingError {
  constructor(message = 'Сессия VK недействительна. Войдите в аккаунт ещё раз.') {
    super(message);
  }
}

export class VkSecurityCheckError extends UserFacingError {
  constructor(message = 'VK запросил проверку безопасности. Откройте окно входа и выполните её вручную.') {
    super(message);
  }
}

export class VkAccessError extends UserFacingError {}

export class VkRateLimitError extends UserFacingError {
  constructor(message = 'VK временно ограничил выдачу аудиоссылок. Нужно немного подождать.') {
    super(message);
  }
}

export class OperationCancelledError extends Error {
  constructor() {
    super('Операция отменена');
    this.name = 'OperationCancelledError';
  }
}

export function publicError(error: unknown, fallback = 'Неизвестная ошибка. Попробуйте ещё раз.'): string {
  const message = error instanceof Error ? error.message : String(error || fallback);
  return sanitizePublicMessage(message || fallback);
}

export function sanitizePublicMessage(message: string): string {
  return message
    .replace(/https?:\/\/[^\s'"<>]+/gi, '<ссылка скрыта>')
    .replace(/(remixsid\w*|access_token|cookie)\s*[:=]\s*[^\s;,]+/gi, '$1=<скрыто>')
    .slice(0, 700);
}
