import { Module } from '@nestjs/common';
import { DaybookModule } from '../daybook/daybook.module';
import { EntriesModule } from '../entries/entries.module';
import { FolioModule } from '../folio/folio.module';
import { ServiceRequestsController } from './service-requests.controller';
import { ServiceRequestsService } from './service-requests.service';

@Module({ imports: [DaybookModule, EntriesModule, FolioModule], controllers: [ServiceRequestsController], providers: [ServiceRequestsService], exports: [ServiceRequestsService] })
export class ServiceRequestsModule {}
