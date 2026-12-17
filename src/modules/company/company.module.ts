import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CompanyController } from './company.controller';
import { CompanyService } from './company.service';
import { Company } from './entities/company.entity';
import { AuthModule } from '../auth/auth.module';
import { NFeModule } from '../nfe/nfe.module';
import { NfseModule } from '../nfse/nfse.module';
import { CompanyNfeBootstrap } from './company-nfe.bootstrap';

@Module({
  imports: [TypeOrmModule.forFeature([Company]), AuthModule, NFeModule, NfseModule],
  controllers: [CompanyController],
  providers: [CompanyService, CompanyNfeBootstrap],
  exports: [CompanyService],
})
export class CompanyModule {}
