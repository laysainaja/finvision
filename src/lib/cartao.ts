// Mesma regra do servidor (server/cartoes.js), para mostrar o vencimento enquanto a pessoa preenche.
import type { Cartao } from '../types';

const pad = (n: number) => String(n).padStart(2, '0');
function diaDoMes(ano: number, mes: number, dia: number) {
  const a = ano + Math.floor(mes / 12);
  const m = ((mes % 12) + 12) % 12;
  const ultimo = new Date(Date.UTC(a, m + 1, 0)).getUTCDate();
  return `${a}-${pad(m + 1)}-${pad(Math.min(dia, ultimo))}`;
}

/** Vencimento da fatura em que cai uma compra (i = 0 é a 1ª parcela; as seguintes, uma fatura depois da outra). */
export function vencimentoFatura(c: Pick<Cartao, 'dia_fechamento' | 'dia_vencimento'>, dataCompra: string, i = 0) {
  const [y, m] = dataCompra.split('-').map(Number);
  const mesFechamento = dataCompra <= diaDoMes(y, m - 1, c.dia_fechamento) ? m - 1 : m;
  return diaDoMes(y, mesFechamento + (c.dia_vencimento > c.dia_fechamento ? 0 : 1) + i, c.dia_vencimento);
}

export const nomeCartao = (c: Pick<Cartao, 'nome' | 'final'>) => (c.final ? `${c.nome} · final ${c.final}` : c.nome);
