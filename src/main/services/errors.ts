import type { ProductError, ProductErrorCode, Result } from '../../shared/models'

export class AppError extends Error {
  constructor(
    public readonly code: ProductErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'AppError'
  }
}

export function productError(error: unknown, fallback = '操作失败，请稍后重试。'): ProductError {
  if (error instanceof AppError) return { code: error.code, message: error.message }
  return { code: 'STORAGE_FAILED', message: fallback }
}

export async function asResult<T>(operation: () => Promise<T>, fallback?: string): Promise<Result<T>> {
  try {
    return { ok: true, value: await operation() }
  } catch (error) {
    return { ok: false, error: productError(error, fallback) }
  }
}

