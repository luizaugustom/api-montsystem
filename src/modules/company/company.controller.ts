import { Body, Controller, Get, Post, UseGuards, UploadedFile, UseInterceptors, Logger } from '@nestjs/common';
import { CompanyService, CompanyConfig } from './company.service';
import { AuthGuard } from '../auth/auth.guard';
import { SettingsUnlockGuard } from '../auth/settings-unlock.guard';
import { PermissionsGuard } from '../../shared/guards/permissions.guard';
import { Permissions } from '../../shared/decorators/permissions.decorator';
import { FileInterceptor } from '@nestjs/platform-express';
import * as fs from 'fs';
import * as path from 'path';
import { NFeSignatureService } from '../nfe/services/nfe-signature.service';
import { NFeConfigService } from '../nfe/services/nfe-config.service';
import { FocusNfeService, NfemontEmpresa } from '../nfse/services/focus-nfe.service';

@Controller('company')
@UseGuards(AuthGuard, PermissionsGuard)
export class CompanyController {
  private readonly logger = new Logger(CompanyController.name);

  constructor(
    private readonly service: CompanyService,
    private readonly nfeSignature: NFeSignatureService,
    private readonly nfeConfig: NFeConfigService,
    private readonly focusNfe: FocusNfeService,
  ) {}

  @Get()
  @Permissions('company', 'view')
  async getConfig() {
    const local = await this.service.get();

    try {
      const emitente = await this.focusNfe.getEmpresaEmitente();
      const fromNfe = mapNfemontToCompanyConfig(emitente, local);

      // Espelha cadastro NFEMont no Postgres (preserva certificado/email/paths locais).
      await this.service.save({
        ...fromNfe,
        certificate: local?.certificate ?? fromNfe.certificate,
        email: local?.email ?? fromNfe.email,
        paths: local?.paths ?? fromNfe.paths,
      });

      return {
        ...fromNfe,
        certificate: local?.certificate ?? fromNfe.certificate,
        email: local?.email,
        paths: local?.paths,
        source: 'nfemont',
      };
    } catch (e: any) {
      this.logger.debug(`GET /company sem NFEMont: ${e?.message || e}`);
      return local ? { ...local, source: 'local' } : null;
    }
  }

  @Post()
  @UseGuards(SettingsUnlockGuard)
  @Permissions('company', 'edit')
  async saveConfig(@Body() body: CompanyConfig) {
    const res = await this.service.save(body);
    const saved = await this.service.get();
    if (saved) this.nfeConfig.applyFromCompany(saved);
    return res;
  }

  @Post('certificate')
  @UseGuards(SettingsUnlockGuard)
  @UseInterceptors(FileInterceptor('file'))
  @Permissions('company', 'edit')
  async uploadCertificate(@UploadedFile() file: Express.Multer.File, @Body('password') password: string) {
    if (!file) {
      return { message: 'Arquivo não enviado' };
    }
    const dir = path.join(process.cwd(), 'storage', 'certs');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const certPath = path.join(dir, file.originalname);
    fs.writeFileSync(certPath, file.buffer);

    // AVISO: o .pfx é gravado em disco local. Em ambientes com filesystem efêmero
    // (Vercel, DigitalOcean App Platform), o arquivo se perde a cada deploy/restart
    // e o certificado precisará ser reenviado. TODO: armazenar como bytea no banco.
    // eslint-disable-next-line no-console
    console.warn(
      `[company] Certificado gravado em disco local (${certPath}). ` +
        'Em ambientes efêmeros isso não persiste entre deploys.',
    );

    const cfg = (await this.service.get()) || ({} as any);
    const newCfg = { ...(cfg || {}), certificate: { path: certPath, password } };
    await this.service.save(newCfg as CompanyConfig);
    const saved = await this.service.get();
    if (saved) this.nfeConfig.applyFromCompany(saved);
    return { message: 'Certificado salvo', path: certPath };
  }

  @Get('certificate-info')
  @UseGuards(SettingsUnlockGuard)
  @Permissions('company', 'view')
  async certificateInfo() {
    const cfg = await this.service.get();
    if (!cfg?.certificate?.path) return { valid: false, message: 'Certificado não configurado' };
    try {
      const info = this.nfeSignature.getCertificateInfo(cfg.certificate.path, cfg.certificate.password);
      return { valid: true, info };
    } catch (e: any) {
      return { valid: false, message: e.message };
    }
  }
}

function mapNfemontToCompanyConfig(
  emitente: NfemontEmpresa,
  local: CompanyConfig | null,
): CompanyConfig {
  const end = emitente.endereco || {};
  const ambiente =
    emitente.ambiente_padrao === 'producao' || emitente.ambiente === 'producao'
      ? 'producao'
      : (local?.environment ?? 'homologacao');

  return {
    environment: ambiente,
    uf: (end.uf || local?.uf || 'SP').toUpperCase(),
    company: {
      cnpj: String(emitente.cnpj || '').replace(/\D/g, ''),
      ie: emitente.inscricao_estadual || local?.company?.ie || '',
      im: emitente.inscricao_municipal || '',
      name: emitente.razao_social || local?.company?.name || '',
      fantasy: emitente.nome_fantasia || local?.company?.fantasy || '',
      crt: Number(emitente.regime_tributario ?? local?.company?.crt ?? 1),
      address: {
        street: end.logradouro || local?.company?.address?.street || '',
        number: end.numero || local?.company?.address?.number || '',
        neighborhood: end.bairro || local?.company?.address?.neighborhood || '',
        cep: (end.cep || local?.company?.address?.cep || '').replace(/\D/g, ''),
        city: end.municipio || local?.company?.address?.city || '',
        cityCode: end.codigo_municipio || local?.company?.address?.cityCode || '',
        state: (end.uf || local?.company?.address?.state || 'SP').toUpperCase(),
        complement: end.complemento || local?.company?.address?.complement || '',
      },
      contact: {
        phone: local?.company?.contact?.phone || '',
        email: local?.company?.contact?.email || '',
      },
    },
    certificate: local?.certificate ?? { path: '', password: '' },
    email: local?.email,
    paths: local?.paths,
  };
}
