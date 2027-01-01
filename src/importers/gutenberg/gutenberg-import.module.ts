import { Module } from '@nestjs/common';
import { PrismaModule } from '@/prisma/prisma.module';
import { SourceCacheModule } from '@/source-cache/source-cache.module';

@Module({ imports: [PrismaModule, SourceCacheModule] })
export class GutenbergImportModule {}
