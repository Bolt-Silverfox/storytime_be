import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Observable, catchError, from, mergeMap, throwError } from 'rxjs';
import { PrismaService } from '@/prisma/prisma.service';
import { isSessionLive, SessionRevokedError } from '@/prisma/live-session';
import type { OptionalAuthRequest } from '@/shared/guards/auth.guard';

@Injectable()
export class RevokedSessionInterceptor implements NestInterceptor {
  constructor(private readonly prisma: PrismaService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const auth = context
      .switchToHttp()
      .getRequest<OptionalAuthRequest>().authUserData;
    return next
      .handle()
      .pipe(
        catchError((error: unknown) =>
          from(this.revokedOr(auth, error)).pipe(
            mergeMap((replaced) => throwError(() => replaced)),
          ),
        ),
      );
  }

  private async revokedOr(
    auth: OptionalAuthRequest['authUserData'],
    error: unknown,
  ): Promise<unknown> {
    if (error instanceof SessionRevokedError || !auth?.authSessionId) {
      return error;
    }
    const live = await isSessionLive(
      this.prisma,
      auth.userId,
      auth.authSessionId,
    ).catch(() => true);
    return live ? error : new SessionRevokedError();
  }
}
