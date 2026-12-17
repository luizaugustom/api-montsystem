/** Emissão homolog — JOSE LUCAS. */
import * as path from 'path';
import * as jwt from 'jsonwebtoken';
import axios from 'axios';
require('dotenv').config({ path: path.join(process.cwd(), '.env') });

const API = `http://127.0.0.1:${process.env.PORT || 3000}/api`;
const CUSTOMER_ID = '9be4991a-cd12-4c13-a653-ab8908cd186a';

async function main() {
  const token = jwt.sign(
    { sub: '845ad801-2d74-49ec-b580-82139e6cd4a3', username: 'la@montsoftwares.com', tokenVersion: 1 },
    process.env.JWT_SECRET!,
    { expiresIn: '1h' },
  );
  const auth = { Authorization: `Bearer ${token}` };
  const cust = await axios.get(`${API}/customers/${CUSTOMER_ID}`, { headers: auth });
  const next = await axios.get(`${API}/invoices/next-number/1`, { headers: auth });
  // Fato gerador antes de 01/11/2026: Paulistana ainda aceita Simples (leiaute 1).
  const fg = process.env.NFSE_DATA_TESTE || '2026-10-30';
  const valor = Number(cust.data.monthlyValue) || 500;
  const descricao = String(cust.data.productDescription || 'Personalizado').trim();
  const number = `T${Date.now().toString().slice(-8)}`;
  const created = await axios.post(`${API}/invoices`, {
    number, series: '1', type: 'nfse', issueDate: fg,
    totalValue: valor, customerId: CUSTOMER_ID, description: descricao,
    nfse: { codigoServico: '06298', descricaoDetalhada: descricao, issAliquota: 2, issRetencao: false, dataPrestacao: fg, valores: { total: valor } },
  }, { headers: auth, validateStatus: () => true });
  console.log('create', created.status, created.data?.id, 'fg', fg);
  if (!created.data?.id) { console.log(created.data); process.exit(1); }
  const emitted = await axios.post(`${API}/invoices/${created.data.id}/send-nfse`, {}, { headers: auth, validateStatus: () => true });
  const inv = emitted.data?.invoice || emitted.data;
  console.log(JSON.stringify({ http: emitted.status, invoiceStatus: inv?.status, nfseStatus: inv?.nfseStatus, nfseNumber: inv?.nfseNumber, nfseUrlPdf: inv?.nfseUrlPdf, rejection: inv?.rejectionReason || inv?.nfseRejectionReason || emitted.data?.message }, null, 2));
}
main().catch((e) => { console.error(e?.response?.data || e); process.exit(1); });
