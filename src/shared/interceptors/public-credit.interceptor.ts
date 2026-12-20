import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
  StreamableFile,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';
import { maskSourceFieldsForPublic } from '../utils/public-credit.util';

const ADMIN_PATH = /^(?:\/api\/v\d+)?\/admin(?:[/?#]|$)/i;

const isRawBody = (data: unknown): boolean =>
  data instanceof StreamableFile ||
  data instanceof ArrayBuffer ||
  ArrayBuffer.isView(data) ||
  typeof (data as { pipe?: unknown } | null)?.pipe === 'function';

@Injectable()
export class PublicCreditInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const req = context
      .switchToHttp()
      .getRequest<{ originalUrl?: string; url?: string }>();
    const url = req.originalUrl ?? req.url ?? '';
    if (ADMIN_PATH.test(url)) return next.handle();
    return next
      .handle()
      .pipe(
        map((data) =>
          isRawBody(data) ? data : maskSourceFieldsForPublic(data),
        ),
      );
  }
}
