import { Module } from '@nestjs/common';
import { DaybookModule } from '../daybook/daybook.module';
import { EntriesModule } from '../entries/entries.module';
import { FolioModule } from '../folio/folio.module';
import { LaundryController } from './laundry.controller';
import { LaundryService } from './laundry.service';

@Module({ imports: [DaybookModule, EntriesModule, FolioModule], controllers: [LaundryController], providers: [LaundryService], exports: [LaundryService] })
export class LaundryModule {}
