import axios from 'axios';

/** Cache simples CEP → IBGE (evita bater no ViaCEP a cada emissão). */
const cache = new Map<string, string>();

/**
 * Resolve o código IBGE do município pelo CEP (ViaCEP).
 * Retorna null se não achar — caller mantém o fallback.
 */
export async function ibgeFromCep(cepRaw?: string | null): Promise<string | null> {
  const cep = String(cepRaw || '').replace(/\D/g, '');
  if (cep.length !== 8) return null;
  if (cache.has(cep)) return cache.get(cep)!;

  try {
    const res = await axios.get(`https://viacep.com.br/ws/${cep}/json/`, {
      timeout: 5000,
      validateStatus: () => true,
    });
    if (res.status !== 200 || res.data?.erro) return null;
    const ibge = String(res.data?.ibge || '').replace(/\D/g, '');
    if (ibge.length !== 7) return null;
    cache.set(cep, ibge);
    return ibge;
  } catch {
    return null;
  }
}
