import { Module } from '@nestjs/common';
import { DaybookModule } from '../daybook/daybook.module';
import { EntriesModule } from '../entries/entries.module';
import { FolioModule } from '../folio/folio.module';
import { KotsController } from './kots.controller';
import { KotsService } from './kots.service';

@Module({ imports: [DaybookModule, EntriesModule, FolioModule], controllers: [KotsController], providers: [KotsService], exports: [KotsService] })
export class KotsModule {}
