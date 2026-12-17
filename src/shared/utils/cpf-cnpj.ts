/** Remove máscara; retorna só dígitos. */
export function onlyDigits(value: string | null | undefined): string {
  return String(value || '').replace(/\D/g, '');
}

function checkDigit(base: string, weights: number[]): string {
  const sum = weights.reduce((acc, w, i) => acc + Number(base[i]) * w, 0);
  const mod = sum % 11;
  return mod < 2 ? '0' : String(11 - mod);
}

export function isValidCpf(digits: string): boolean {
  const cpf = onlyDigits(digits);
  if (cpf.length !== 11 || /^(\d)\1+$/.test(cpf)) return false;
  const d1 = checkDigit(cpf.slice(0, 9), [10, 9, 8, 7, 6, 5, 4, 3, 2]);
  const d2 = checkDigit(cpf.slice(0, 9) + d1, [11, 10, 9, 8, 7, 6, 5, 4, 3, 2]);
  return cpf.endsWith(d1 + d2);
}

export function isValidCnpj(digits: string): boolean {
  const cnpj = onlyDigits(digits);
  if (cnpj.length !== 14 || /^(\d)\1+$/.test(cnpj)) return false;
  const w1 = [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
  const w2 = [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
  const d1 = checkDigit(cnpj.slice(0, 12), w1);
  const d2 = checkDigit(cnpj.slice(0, 12) + d1, w2);
  return cnpj.endsWith(d1 + d2);
}

/** CPF (11) ou CNPJ (14) com dígitos verificadores válidos. */
export function isValidCpfOrCnpj(value: string | null | undefined): boolean {
  const digits = onlyDigits(value);
  if (digits.length === 11) return isValidCpf(digits);
  if (digits.length === 14) return isValidCnpj(digits);
  return false;
}
