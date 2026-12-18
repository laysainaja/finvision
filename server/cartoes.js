// Cartão de crédito. Cada compra é uma conta a pagar comum (com categoria, centro de custo etc.) que já nasce
// com o vencimento da fatura certa: compra até o dia de fechamento entra na fatura que fecha naquele mês;
// depois dele, na do mês seguinte. A fatura é o conjunto das compras do cartão com o mesmo vencimento;
// pagar a fatura é dar baixa em todas de uma vez, na conta bancária que paga o cartão.
import express from 'express';
import { all, get, hoje, STATUS_SQL } from './db.js';
import { check, isDate, isCents, optText, optId, idParam } from './util.js';
import { resolverContato } from './contatos.js';

export const cartoesRouter = express.Router({ mergeParams: true });

const pad = (n) => String(n).padStart(2, '0');
/** Dia `dia` do mês (ano, mês 0–11, pode passar de 11 ou ficar negativo); se o mês for mais curto, o último dia. */
function diaDoMes(ano, mes, dia) {
  const a = ano + Math.floor(mes / 12);
  const m = ((mes % 12) + 12) % 12;
  const ultimo = new Date(Date.UTC(a, m + 1, 0)).getUTCDate();
  return `${a}-${pad(m + 1)}-${pad(Math.min(dia, ultimo))}`;
}

/**
 * Vencimento da fatura em que cai uma compra (parcela 1 = i 0; as seguintes, uma fatura depois da outra).
 * Ex.: fecha dia 27, vence dia 4 — compra em 20/03 vence 04/04; compra em 28/03 vence 04/05.
 * Se o vencimento é depois do fechamento no mês (fecha 3, vence 10), a fatura vence no mesmo mês em que fecha.
 */
export function vencimentoFatura(cartao, dataCompra, i = 0) {
  const [y, m] = dataCompra.split('-').map(Number);
  const fechaEsteMes = diaDoMes(y, m - 1, cartao.dia_fechamento);
  const mesFechamento = dataCompra <= fechaEsteMes ? m - 1 : m; // 0–11 (ou 12 = janeiro do ano seguinte)
  const mesVencimento = mesFechamento + (cartao.dia_vencimento > cartao.dia_fechamento ? 0 : 1) + i;
  return diaDoMes(y, mesVencimento, cartao.dia_vencimento);
}

/** Dia em que fecha a fatura que vence em `vencimento`. */
export function fechamentoDaFatura(cartao, vencimento) {
  const [y, m] = vencimento.split('-').map(Number);
  const mes = m - 1 - (cartao.dia_vencimento > cartao.dia_fechamento ? 0 : 1);
  return diaDoMes(y, mes, cartao.dia_fechamento);
}

export async function buscarCartao(id, eid) {
  const c = await get('SELECT * FROM cartoes WHERE id = :id AND empresa_id = :eid', { id: idParam(id), eid });
  check(c, 'Cartão não encontrado.', 404);
  return c;
}

async function lerCartao(body, eid) {
  const c = {
    nome: optText(body.nome),
    final: optText(body.final),
    dia_fechamento: Number(body.dia_fechamento),
    dia_vencimento: Number(body.dia_vencimento),
    conta_bancaria_id: optId(body.conta_bancaria_id),
    ativo: body.ativo !== false,
    limite: body.limite === null || body.limite === undefined || body.limite === '' || body.limite === 0 ? null : body.limite,
  };
  check(c.limite === null || (isCents(c.limite) && c.limite > 0), 'Limite inválido.');
  check(c.nome, 'Dê um nome ao cartão (ex.: Nubank PJ).');
  check(c.final === null || /^\d{4}$/.test(c.final), 'Final do cartão: os 4 últimos números.');
  check(Number.isInteger(c.dia_fechamento) && c.dia_fechamento >= 1 && c.dia_fechamento <= 31, 'Dia de fechamento: de 1 a 31.');
  check(Number.isInteger(c.dia_vencimento) && c.dia_vencimento >= 1 && c.dia_vencimento <= 31, 'Dia de vencimento: de 1 a 31.');
  check(c.dia_fechamento !== c.dia_vencimento, 'O fechamento e o vencimento não podem ser no mesmo dia.');
  check(c.conta_bancaria_id, 'Escolha a conta bancária que paga a fatura.');
  check(await get('SELECT 1 FROM contas_bancarias WHERE id = :id AND empresa_id = :eid', { id: c.conta_bancaria_id, eid }), 'Conta bancária inválida.');
  // Fornecedor da fatura (o banco do cartão): vira cadastro, para poder ter chave Pix e pagar como as outras despesas.
  const contato = await resolverContato(eid, optText(body.fornecedor), 'pagar');
  c.fornecedor = contato?.nome ?? null;
  c.contato_id = contato?.id ?? null;
  return c;
}

// Faturas de um cartão: compras agrupadas pelo vencimento.
const FATURAS_SQL = `
  SELECT l.vencimento::text AS vencimento, COUNT(*) FILTER (WHERE l.restante_de IS NULL)::int AS compras, SUM(l.valor)::bigint AS total,
    COALESCE(SUM(l.valor) FILTER (WHERE l.data_pagamento IS NULL), 0)::bigint AS em_aberto,
    COUNT(*) FILTER (WHERE l.data_pagamento IS NULL)::int AS compras_em_aberto,
    MAX(l.data_pagamento)::text AS pago_em,
    COALESCE(json_agg(json_build_object('d', l.data_pagamento::text, 'v', l.valor)) FILTER (WHERE l.data_pagamento IS NOT NULL), '[]') AS pagos
  FROM lancamentos l WHERE l.empresa_id = :eid AND l.cartao_id = :cartao AND l.tipo = 'pagar'
  GROUP BY l.vencimento ORDER BY l.vencimento`;

function situacaoFatura(cartao, f, dia) {
  const fechamento = fechamentoDaFatura(cartao, f.vencimento);
  const situacao = f.compras_em_aberto === 0 ? 'paga' : dia <= fechamento ? 'aberta' : dia <= f.vencimento ? 'fechada' : 'vencida';
  // Antecipado: o que foi pago até o dia do fechamento. Abate o valor da fatura (ela fecha valendo só o resto);
  // o que é pago depois do fechamento é pagamento da fatura, e o valor dela não muda.
  const { pagos = [], ...resto } = f;
  const antecipado = (typeof pagos === 'string' ? JSON.parse(pagos) : pagos).filter((p) => p.d <= fechamento).reduce((s, p) => s + Number(p.v), 0);
  return { ...resto, fechamento, situacao, antecipado };
}

cartoesRouter.get('/cartoes', async (req, res) => {
  const cartoes = await all(
    `SELECT k.*, cb.nome AS conta_nome FROM cartoes k LEFT JOIN contas_bancarias cb ON cb.id = k.conta_bancaria_id
     WHERE k.empresa_id = :eid ORDER BY k.ativo DESC, k.nome`,
    { eid: req.eid },
  );
  // No topo vai só a fatura a pagar: a mais antiga com compras em aberto até a fatura do momento (parcelas
  // de faturas futuras ficam de fora). Sem nada em aberto, a fatura do momento (onde cai uma compra de hoje).
  const dia = hoje();
  for (const k of cartoes) {
    const atual = vencimentoFatura(k, dia);
    const f = await get(
      `SELECT vencimento::text AS vencimento, SUM(valor)::bigint AS valor FROM lancamentos
       WHERE cartao_id = :k AND tipo = 'pagar' AND data_pagamento IS NULL AND vencimento <= :atual
       GROUP BY vencimento ORDER BY vencimento LIMIT 1`,
      { k: k.id, atual },
    );
    k.fatura_vencimento = f?.vencimento ?? atual;
    k.fatura_valor = Number(f?.valor ?? 0);
  }
  res.json(cartoes);
});

cartoesRouter.post('/cartoes', async (req, res) => {
  const c = await lerCartao(req.body, req.eid);
  const r = await get(
    `INSERT INTO cartoes (empresa_id, nome, final, dia_fechamento, dia_vencimento, conta_bancaria_id, fornecedor, contato_id, ativo, limite)
     VALUES (:eid, :nome, :final, :dia_fechamento, :dia_vencimento, :conta_bancaria_id, :fornecedor, :contato_id, :ativo, :limite) RETURNING *`,
    { ...c, eid: req.eid },
  );
  res.status(201).json(r);
});

// Mudar fechamento/vencimento não mexe nas compras já lançadas (cada uma guarda o vencimento que tinha).
cartoesRouter.put('/cartoes/:id', async (req, res) => {
  const atual = await buscarCartao(req.params.id, req.eid);
  const c = await lerCartao(req.body, req.eid);
  const r = await get(
    `UPDATE cartoes SET nome = :nome, final = :final, dia_fechamento = :dia_fechamento, dia_vencimento = :dia_vencimento,
       conta_bancaria_id = :conta_bancaria_id, fornecedor = :fornecedor, contato_id = :contato_id, ativo = :ativo, limite = :limite
     WHERE id = :id AND empresa_id = :eid RETURNING *`,
    { ...c, id: atual.id, eid: req.eid },
  );
  res.json(r);
});

// Corrige um pagamento da fatura (todas as compras pagas no mesmo dia pela mesma conta): troca a conta e/ou a data.
// Não mexe no que veio da conciliação com o extrato (aí a conta é a do extrato: desfaça a conciliação para mudar).
cartoesRouter.post('/cartoes/:id/fatura/pagamento', async (req, res) => {
  const cartao = await buscarCartao(req.params.id, req.eid);
  const b = req.body ?? {};
  const venc = String(b.vencimento ?? '');
  const data = String(b.data_pagamento ?? '');
  const novaData = String(b.nova_data ?? data);
  check(isDate(venc) && isDate(data), 'Pagamento inválido.');
  check(isDate(novaData), 'Data do pagamento inválida.');
  check(novaData <= hoje(), 'A data do pagamento não pode ser no futuro.');
  const contaAtual = optId(b.conta_atual);
  const novaConta = optId(b.conta_bancaria_id);
  check(novaConta, 'Escolha a conta que pagou.');
  check(await get('SELECT 1 FROM contas_bancarias WHERE id = :id AND empresa_id = :eid', { id: novaConta, eid: req.eid }), 'Conta bancária inválida.');
  const filtro = `empresa_id = :eid AND cartao_id = :cartao AND tipo = 'pagar' AND vencimento = :venc AND data_pagamento = :data
    AND conta_bancaria_id IS NOT DISTINCT FROM :conta`;
  const p = { eid: req.eid, cartao: cartao.id, venc, data, conta: contaAtual };
  const itens = await all(`SELECT id, extrato_lote_id, origem_baixa, (SELECT 1 FROM extrato_itens x WHERE x.lancamento_id = l.id LIMIT 1) AS no_extrato
    FROM lancamentos l WHERE ${filtro}`, p);
  check(itens.length, 'Pagamento não encontrado. Atualize a tela.');
  check(!itens.some((l) => l.extrato_lote_id || l.no_extrato || l.origem_baixa === 'conciliacao'),
    'Este pagamento foi conciliado com o extrato do banco, então a conta é a do extrato. Para mudar, desfaça a conciliação.');
  check(!itens.some((l) => l.origem_baixa === 'asaas'), 'Este pagamento saiu pelo Asaas e não pode ter a conta trocada aqui.');
  const r = await all(`UPDATE lancamentos SET conta_bancaria_id = :nova, data_pagamento = :novaData WHERE ${filtro} RETURNING id`,
    { ...p, nova: novaConta, novaData });
  res.json({ alterados: r.length });
});

// Só exclui cartão sem compras; com compras, desative (as compras continuam nos relatórios).
cartoesRouter.delete('/cartoes/:id', async (req, res) => {
  const c = await buscarCartao(req.params.id, req.eid);
  const usado = await get('SELECT COUNT(*)::int AS n FROM lancamentos WHERE cartao_id = :id', { id: c.id });
  check(!usado.n, `Este cartão tem ${usado.n} compra(s) lançada(s): em vez de excluir, desative-o.`, 409);
  await all('DELETE FROM cartoes WHERE id = :id AND empresa_id = :eid', { id: c.id, eid: req.eid });
  res.json({ ok: true });
});

cartoesRouter.get('/cartoes/:id/faturas', async (req, res) => {
  const cartao = await buscarCartao(req.params.id, req.eid);
  const dia = hoje();
  const faturas = (await all(FATURAS_SQL, { eid: req.eid, cartao: cartao.id })).map((f) => situacaoFatura(cartao, f, dia));
  // A fatura do momento (onde cai uma compra feita hoje) aparece mesmo sem compras.
  const atual = vencimentoFatura(cartao, dia);
  if (!faturas.some((f) => f.vencimento === atual)) {
    faturas.push(situacaoFatura(cartao, { vencimento: atual, compras: 0, total: 0, em_aberto: 0, compras_em_aberto: 0, pago_em: null, pagos: [] }, dia));
    faturas.sort((a, b) => a.vencimento.localeCompare(b.vencimento));
  }
  res.json({ cartao, fatura_atual: atual, faturas });
});

cartoesRouter.get('/cartoes/:id/fatura', async (req, res) => {
  const cartao = await buscarCartao(req.params.id, req.eid);
  const venc = String(req.query.vencimento ?? '');
  check(isDate(venc), 'Vencimento inválido.');
  const compras = await all(
    `SELECT l.*, ${STATUS_SQL} AS status, c.nome AS categoria_nome, cb.nome AS conta_nome,
       COALESCE(l.extrato_lote_id, (SELECT x.id FROM extrato_itens x WHERE x.lancamento_id = l.id)) AS extrato_id
     FROM lancamentos l LEFT JOIN categorias c ON c.id = l.categoria_id LEFT JOIN contas_bancarias cb ON cb.id = l.conta_bancaria_id
     WHERE l.empresa_id = :eid AND l.cartao_id = :cartao AND l.tipo = 'pagar' AND l.vencimento = :venc
     ORDER BY COALESCE(l.data_compra, l.vencimento), l.id`,
    { eid: req.eid, cartao: cartao.id, venc, hoje: hoje() },
  );
  res.json({ vencimento: venc, fechamento: fechamentoDaFatura(cartao, venc), compras });
});
