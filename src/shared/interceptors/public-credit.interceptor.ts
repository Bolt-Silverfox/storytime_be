import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';
import { maskSourceFieldsForPublic } from '../utils/public-credit.util';

const ADMIN_PATH = /^(?:\/api\/v\d+)?\/admin(?:[/?#]|$)/i;

@Injectable()
export class PublicCreditInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const req = context
      .switchToHttp()
      .getRequest<{ originalUrl?: string; url?: string }>();
    const url = req.originalUrl ?? req.url ?? '';
    if (ADMIN_PATH.test(url)) return next.handle();
    return next.handle().pipe(map((data) => maskSourceFieldsForPublic(data)));
  }
}
