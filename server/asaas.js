// Integração com o Asaas. Leitura:
// - cobranças viram contas a receber (em aberto);
// - as movimentações da conta entram no extrato da conciliação como pendentes.
// Nada recebe baixa nem é conciliado sozinho: a pessoa concilia cada movimento (é a conciliação que dá a baixa).
// Roda ao abrir a conciliação, no botão "Atualizar agora" e pelo webhook do Asaas (cobrança criada, paga, apagada...).
// Pagamentos (só nas contas em que o dono ligou): a conta a pagar é preparada, a pessoa confere e dá o OK, e só então a
// transferência Pix sobe ao Asaas, sempre agendada, para ficar esperando a aprovação com token lá. Quando o Asaas
// conclui, o pagamento aparece como concluído e o movimento cai pendente na conciliação. O FinVision nunca aprova.
// A chave de API de cada conta fica no Vault do Supabase ('asaas_conta_<id>'); só o dono cadastra e ninguém a lê de volta.
import express from 'express';
import { timingSafeEqual } from 'node:crypto';
import { all, get, transaction, hoje } from './db.js';
import { check, isDate, optId, idParam, addDays, pgArray } from './util.js';
import { pertence, inserirLancamento } from './api.js';
import { resolverContato } from './contatos.js';

export const asaasRouter = express.Router({ mergeParams: true });

const nomeSegredo = (contaId) => `asaas_conta_${contaId}`;
const ABERTAS = ['PENDING', 'OVERDUE', 'CONFIRMED', 'AWAITING_RISK_ANALYSIS']; // CONFIRMED = cartão aprovado, ainda não caiu
const PAGAS = ['RECEIVED', 'RECEIVED_IN_CASH', 'DUNNING_RECEIVED'];
const FORMA = { PIX: 'Pix', BOLETO: 'Boleto bancário', CREDIT_CARD: 'Cartão de crédito', DEBIT_CARD: 'Cartão de débito', TRANSFER: 'Transferência bancária' };
const centavos = (v) => Math.round(Number(v) * 100);

// ---------- Cliente HTTP do Asaas ----------
// Chave de sandbox ("hmlg") vai para o sandbox; ASAAS_URL troca o endereço (usado nos testes).
function urlBase(chave) {
  return process.env.ASAAS_URL ?? (chave.includes('_hmlg_') ? 'https://api-sandbox.asaas.com/v3' : 'https://api.asaas.com/v3');
}

async function asaas(chave, caminho, params = {}, { method = 'GET', body } = {}) {
  const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null)).toString();
  const r = await fetch(`${urlBase(chave)}${caminho}${qs ? '?' + qs : ''}`, {
    method,
    headers: { access_token: chave, 'User-Agent': 'FinVision/1.0', accept: 'application/json', ...(body && { 'Content-Type': 'application/json' }) },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  if (r.status === 401) throw new Error('O Asaas recusou a chave de API (401). Confira a chave cadastrada.');
  if (!r.ok) {
    // O Asaas explica o erro em errors[].description (ex.: chave Pix inválida, saldo insuficiente).
    const motivo = await r.json().then((j) => j?.errors?.map((e) => e.description).filter(Boolean).join('; ')).catch(() => null);
    throw new Error(motivo ? `Asaas: ${motivo}` : `O Asaas respondeu ${r.status} em ${caminho}.`);
  }
  return r.json();
}

// Lista paginada (o Asaas devolve no máximo 100 por vez).
async function todas(chave, caminho, params) {
  const itens = [];
  for (let offset = 0, pagina = 0; pagina < 100; pagina++, offset += 100) {
    const r = await asaas(chave, caminho, { ...params, offset, limit: 100 });
    itens.push(...(r.data ?? []));
    if (!r.hasMore) break;
  }
  return itens;
}

async function lerChave(contaId) {
  const r = await get('SELECT decrypted_secret AS chave FROM vault.decrypted_secrets WHERE name = :n', { n: nomeSegredo(contaId) });
  return r?.chave ?? null;
}

async function guardarChave(contaId, chave) {
  const existente = await get('SELECT id FROM vault.secrets WHERE name = :n', { n: nomeSegredo(contaId) });
  if (existente) await get('SELECT vault.update_secret(:id::uuid, :s)', { id: existente.id, s: chave });
  else await get("SELECT vault.create_secret(:s, :n, 'Chave de API do Asaas (FinVision)')", { s: chave, n: nomeSegredo(contaId) });
}

// ---------- Cobranças → contas a receber ----------

/**
 * Lançamento que já corresponde à cobrança: pelo id do Asaas; pelo número da fatura (no documento, "Fatura 123", ou na
 * descrição, "fatura nr. 123", como vem do Conta Azul); ou uma conta a receber em aberto lançada à mão com o mesmo valor,
 * vencimento até 3 dias de diferença e mesmo dia ou mesma primeira palavra no nome do cliente.
 */
async function acharExistente(eid, p, nome) {
  const porId = await get('SELECT id, data_pagamento, asaas_id, contato_id FROM lancamentos WHERE empresa_id = :eid AND asaas_id = :aid', { eid, aid: p.id });
  if (porId) return porId;
  if (p.invoiceNumber) {
    const porFatura = await get(
      `SELECT id, data_pagamento, asaas_id, contato_id FROM lancamentos WHERE empresa_id = :eid AND tipo = 'receber' AND asaas_id IS NULL
         AND (documento = :doc OR descricao ~* :re) ORDER BY data_pagamento NULLS FIRST LIMIT 1`,
      { eid, doc: `Fatura ${p.invoiceNumber}`, re: `fatura nr\\.? *${p.invoiceNumber}\\M` },
    );
    if (porFatura) return porFatura;
  }
  const primeira = (nome ?? '').split(/\s+/)[0] ?? '';
  return get(
    `SELECT id, data_pagamento, asaas_id, contato_id FROM lancamentos WHERE empresa_id = :eid AND tipo = 'receber' AND asaas_id IS NULL
       AND data_pagamento IS NULL AND valor = :valor AND vencimento BETWEEN :venc::date - 3 AND :venc::date + 3
       AND (vencimento = :venc OR (:p1 <> '' AND split_part(upper(COALESCE(contato, '')), ' ', 1) = :p1))
     ORDER BY abs(vencimento - :venc::date) LIMIT 1`,
    { eid, valor: centavos(p.value), venc: p.dueDate, p1: primeira.toUpperCase() },
  );
}

/** Cria ou atualiza a conta a receber de uma cobrança, sempre em aberto (a baixa vem da conciliação). O que já foi
 * pago (à mão, por planilha ou na conciliação) não é mexido. */
async function aplicarCobranca(cfg, p, clientes, chave, apagada = false) {
  const eid = cfg.empresa_id;
  const documento = p.invoiceNumber ? `Fatura ${p.invoiceNumber}` : null;
  const nome = await nomeCliente(chave, p.customer, clientes);
  const atual = await acharExistente(eid, p, nome);
  // O cadastro do lançamento já existente diz quem é este cliente do Asaas no FinVision (fica guardado para as próximas).
  if (atual?.contato_id && p.customer) {
    await all('INSERT INTO asaas_clientes (empresa_id, cliente_asaas, contato_id) VALUES (:eid, :c, :ct) ON CONFLICT DO NOTHING', { eid, c: p.customer, ct: atual.contato_id });
  }
  const paga = PAGAS.includes(p.status);
  // Antecipada (o dinheiro já entrou na antecipação) ou vencida antes da data escolhida (cobrança antiga esquecida aberta
  // no Asaas): não vira conta a receber. Se uma já tinha sido criada por aqui, sai.
  if (!paga && (p.anticipated || (p.dueDate && p.dueDate < cfg.desde))) {
    if (atual && !atual.data_pagamento && atual.asaas_id === p.id) {
      await all('DELETE FROM lancamentos WHERE id = :id', { id: atual.id });
      return 'removida';
    }
    return null;
  }
  if (apagada || p.deleted || p.status === 'REFUNDED' || p.status === 'REFUND_REQUESTED') {
    // Cobrança apagada/estornada antes de pagar: some das contas a receber. Paga e estornada fica como está (o estorno aparece no extrato).
    if (atual && !atual.data_pagamento) {
      await all('DELETE FROM lancamentos WHERE id = :id', { id: atual.id });
      return 'removida';
    }
    return null;
  }
  if (!paga && !ABERTAS.includes(p.status)) return null;
  const valor = centavos(p.value);

  if (atual) {
    if (atual.data_pagamento) {
      // Já baixado (à mão, por planilha ou antes): só guarda o id do Asaas para reconhecer da próxima vez.
      if (!atual.asaas_id) await all('UPDATE lancamentos SET asaas_id = :aid WHERE id = :id', { aid: p.id, id: atual.id });
      return null;
    }
    await all(
      `UPDATE lancamentos SET asaas_id = :aid, valor = :valor, vencimento = :venc, conta_bancaria_id = COALESCE(conta_bancaria_id, :conta) WHERE id = :id`,
      { id: atual.id, aid: p.id, valor, venc: p.dueDate, conta: cfg.conta_bancaria_id },
    );
    return 'atualizada';
  }

  const ligado = p.customer
    ? await get('SELECT c.id, c.nome FROM asaas_clientes a JOIN contatos c ON c.id = a.contato_id WHERE a.empresa_id = :eid AND a.cliente_asaas = :c', { eid, c: p.customer })
    : null;
  const contato = ligado ?? (nome ? await resolverContato(eid, nome, 'receber') : null);
  const tipoCobranca = p.installment ? 'Cobrança Parcelada' : p.subscription ? 'Cobrança Recorrente' : 'Cobrança Avulsa';
  const descricao = p.description && !/^descri[cç][aã]o n[aã]o informada$/i.test(p.description) ? p.description : null;
  const id = await inserirLancamento({
    empresa_id: eid, tipo: 'receber',
    descricao: contato?.nome ?? descricao ?? 'Cobrança Asaas',
    contato: contato?.nome ?? null, contato_id: contato?.id ?? null,
    tipo_receita: p.installment || p.subscription ? 'recorrente' : 'avulsa',
    categoria_id: cfg.categoria_receita_id, conta_bancaria_id: cfg.conta_bancaria_id,
    valor, vencimento: p.dueDate, documento,
    observacao: [descricao, `Asaas: ${tipoCobranca}`].filter(Boolean).join(' · '),
    forma_pagamento: FORMA[p.billingType] ?? null,
  });
  await all('UPDATE lancamentos SET asaas_id = :aid WHERE id = :id', { aid: p.id, id });
  return 'criada';
}

// Nome do cliente no Asaas, em maiúsculas como os demais cadastros de cliente (guardado em `clientes` para não repetir a busca).
async function nomeCliente(chave, id, clientes) {
  if (!id) return null;
  if (!clientes.has(id)) {
    const c = await asaas(chave, `/customers/${encodeURIComponent(id)}`).catch(() => null);
    clientes.set(id, c?.name ? String(c.name).trim().toUpperCase() : null);
  }
  return clientes.get(id);
}

// ---------- Transferências (pagamentos) ----------

/** Atualiza o pagamento pelo status da transferência no Asaas. A baixa da conta a pagar vem da conciliação. */
async function aplicarTransferencia(cfg, t) {
  const pg = await get('SELECT * FROM asaas_pagamentos WHERE transfer_id = :t AND conta_bancaria_id = :c', { t: t.id, c: cfg.conta_bancaria_id });
  if (!pg || pg.status === 'pago') return null;
  const status = t.status === 'DONE' ? 'pago' : t.status === 'FAILED' ? 'falhou' : t.status === 'CANCELLED' ? 'cancelado' : 'enviado';
  const erro = t.status === 'FAILED' ? (t.failReason ?? 'A transferência falhou no Asaas.') : t.status === 'BLOCKED' ? 'Transferência bloqueada no Asaas.' : null;
  await all(
    'UPDATE asaas_pagamentos SET status = :st, status_asaas = :sa, autorizado = COALESCE(:au, autorizado), erro = :erro WHERE lancamento_id = :l',
    { st: status, sa: t.status ?? null, au: typeof t.authorized === 'boolean' ? t.authorized : null, erro, l: pg.lancamento_id },
  );
  return status === pg.status ? null : status;
}

// ---------- Sincronização ----------

async function configDaConta(contaId, eid = null) {
  return get(
    `SELECT a.*, cb.nome AS conta_nome FROM asaas_contas a JOIN contas_bancarias cb ON cb.id = a.conta_bancaria_id
     WHERE a.conta_bancaria_id = :c ${eid ? 'AND a.empresa_id = :eid' : ''}`,
    { c: contaId, eid },
  );
}

/** Busca cobranças e movimentações desde a última vez (com 5 dias de folga) e grava. Devolve o que mudou. */
export async function sincronizar(cfg) {
  const chave = await lerChave(cfg.conta_bancaria_id);
  check(chave, 'Esta conta ainda não tem a chave de API do Asaas.');
  const ultima = cfg.sincronizado_em ? addDays(new Date(cfg.sincronizado_em).toISOString().slice(0, 10), -5) : cfg.desde;
  const desde = ultima > cfg.desde ? ultima : cfg.desde;
  const ate = hoje();
  try {
    // Abertas: todas (vencidas e a vencer). Pagas: as que caíram desde a última vez.
    const abertas = [];
    for (const status of ['PENDING', 'OVERDUE', 'CONFIRMED']) abertas.push(...(await todas(chave, '/payments', { status, 'dueDate[ge]': cfg.desde })));
    const pagas = await todas(chave, '/payments', { 'paymentDate[ge]': desde, 'paymentDate[le]': ate });
    const movimentos = await todas(chave, '/financialTransactions', { startDate: desde, finishDate: ate, order: 'asc' });
    // Nomes dos clientes antes da transação, para não segurar o banco esperando o Asaas.
    const clientes = new Map();
    for (const p of [...abertas, ...pagas]) await nomeCliente(chave, p.customer, clientes);
    // Pagamentos enviados que ainda não terminaram: confere o status de cada transferência.
    const enviados = await all("SELECT transfer_id FROM asaas_pagamentos WHERE conta_bancaria_id = :c AND status = 'enviado'", { c: cfg.conta_bancaria_id });
    const transferencias = [];
    for (const e of enviados) transferencias.push(await asaas(chave, `/transfers/${encodeURIComponent(e.transfer_id)}`));

    const resumo = await transaction(async () => {
      const contagem = {};
      // Pagas primeiro: elas costumam achar o lançamento antigo e ensinar quem é cada cliente do Asaas.
      for (const p of [...pagas, ...abertas]) {
        const r = await aplicarCobranca(cfg, p, clientes, chave);
        if (r) contagem[r] = (contagem[r] ?? 0) + 1;
      }
      const pagamentos = {};
      for (const t of transferencias) {
        const r = await aplicarTransferencia(cfg, t);
        if (r) pagamentos[r] = (pagamentos[r] ?? 0) + 1;
      }
      // Período que já tinha sido importado por arquivo (OFX/planilha): o mesmo valor com até 1 dia de diferença é o
      // mesmo movimento e não entra de novo.
      const importados = await all(
        `SELECT data, valor FROM extrato_itens WHERE conta_bancaria_id = :conta AND fitid NOT LIKE 'asaas:%' AND data BETWEEN :de::date - 1 AND :ate::date + 1`,
        { conta: cfg.conta_bancaria_id, de: desde, ate },
      );
      const usados = new Set();
      const jaImportado = (m) => {
        const i = importados.findIndex((x, k) => !usados.has(k) && x.valor === centavos(m.value) && Math.abs(Date.parse(x.data) - Date.parse(m.date)) <= 86400000);
        if (i < 0) return false;
        usados.add(i);
        return true;
      };
      const validos = movimentos.filter((m) => isDate(m.date) && centavos(m.value) !== 0 && !jaImportado(m));
      const inseridos = validos.length ? await all(
        `INSERT INTO extrato_itens (empresa_id, conta_bancaria_id, data, descricao, valor, fitid)
         SELECT :eid::bigint, :conta::bigint, d, NULLIF(t, ''), v, f
         FROM unnest(:datas::date[], :descricoes::text[], :valores::bigint[], :fitids::text[]) AS u(d, t, v, f)
         ON CONFLICT (conta_bancaria_id, fitid) DO NOTHING RETURNING id`,
        {
          eid: cfg.empresa_id, conta: cfg.conta_bancaria_id,
          datas: pgArray(validos.map((m) => m.date)), descricoes: pgArray(validos.map((m) => String(m.description ?? '').trim())),
          valores: pgArray(validos.map((m) => centavos(m.value))), fitids: pgArray(validos.map((m) => `asaas:${m.id}`)),
        },
      ) : [];
      await all('UPDATE asaas_contas SET sincronizado_em = now(), ultimo_erro = NULL WHERE conta_bancaria_id = :c', { c: cfg.conta_bancaria_id });
      return { cobrancas: contagem, pagamentos, movimentos: inseridos.length };
    });
    return resumo;
  } catch (e) {
    await all('UPDATE asaas_contas SET ultimo_erro = :e WHERE conta_bancaria_id = :c', { e: String(e.message).slice(0, 300), c: cfg.conta_bancaria_id });
    throw e;
  }
}

// ---------- Rotas da empresa ----------

const publico = (a, dono) => a && {
  categoria_receita_id: a.categoria_receita_id, categoria_tarifa_id: a.categoria_tarifa_id, desde: a.desde, ativo: a.ativo,
  sincronizado_em: a.sincronizado_em, ultimo_erro: a.ultimo_erro, tem_chave: a.tem_chave, pagamentos: a.pagamentos,
  // O endereço do webhook leva o token; só o dono vê (é ele quem cadastra no painel do Asaas).
  ...(dono && { webhook_caminho: `/api/integracoes/asaas/webhook/${a.conta_bancaria_id}`, webhook_token: a.webhook_token }),
};

asaasRouter.get('/asaas', async (req, res) => {
  const linhas = await all(
    `SELECT a.*, EXISTS (SELECT 1 FROM vault.secrets s WHERE s.name = 'asaas_conta_' || a.conta_bancaria_id) AS tem_chave
     FROM asaas_contas a WHERE a.empresa_id = :eid`,
    { eid: req.eid },
  );
  res.json(Object.fromEntries(linhas.map((a) => [a.conta_bancaria_id, publico(a, req.papel === 'dono')])));
});

asaasRouter.put('/asaas/:conta', async (req, res) => {
  check(req.papel === 'dono', 'Só o dono pode ligar uma conta ao Asaas.', 403);
  const contaId = idParam(req.params.conta);
  await pertence('contas_bancarias', contaId, req.eid);
  const catReceita = optId(req.body.categoria_receita_id);
  const catTarifa = optId(req.body.categoria_tarifa_id);
  await pertence('categorias', catReceita, req.eid);
  await pertence('categorias', catTarifa, req.eid);
  const desde = req.body.desde;
  check(isDate(desde), 'Informe a partir de que data buscar.');
  const chave = typeof req.body.chave === 'string' ? req.body.chave.trim() : '';
  const existente = await configDaConta(contaId, req.eid);
  check(chave || (existente && (await lerChave(contaId))), 'Cole a chave de API do Asaas.');
  if (chave) {
    check(chave.length >= 20 && chave.length <= 500 && !/\s/.test(chave), 'Chave de API inválida.');
    // Testa a chave antes de guardar (só lê o saldo).
    try {
      await asaas(chave, '/finance/balance');
    } catch (e) {
      check(false, e.message);
    }
    await guardarChave(contaId, chave);
  }
  await all(
    `INSERT INTO asaas_contas (conta_bancaria_id, empresa_id, categoria_receita_id, categoria_tarifa_id, desde, ativo, pagamentos)
     VALUES (:c, :eid, :cr, :ct, :desde, :ativo, :pag)
     ON CONFLICT (conta_bancaria_id) DO UPDATE SET categoria_receita_id = excluded.categoria_receita_id,
       categoria_tarifa_id = excluded.categoria_tarifa_id, desde = excluded.desde, ativo = excluded.ativo, pagamentos = excluded.pagamentos`,
    { c: contaId, eid: req.eid, cr: catReceita, ct: catTarifa, desde, ativo: req.body.ativo !== false, pag: req.body.pagamentos === true },
  );
  res.json({ ok: true });
});

asaasRouter.delete('/asaas/:conta', async (req, res) => {
  check(req.papel === 'dono', 'Só o dono pode desligar a integração.', 403);
  const contaId = idParam(req.params.conta);
  await pertence('contas_bancarias', contaId, req.eid);
  await transaction(async () => {
    await all('DELETE FROM asaas_contas WHERE conta_bancaria_id = :c AND empresa_id = :eid', { c: contaId, eid: req.eid });
    await all('DELETE FROM vault.secrets WHERE name = :n', { n: nomeSegredo(contaId) });
  });
  res.json({ ok: true });
});

asaasRouter.post('/asaas/:conta/sincronizar', async (req, res) => {
  const cfg = await configDaConta(idParam(req.params.conta), req.eid);
  check(cfg, 'Esta conta não está ligada ao Asaas.', 404);
  check(cfg.ativo, 'A integração desta conta está pausada.');
  try {
    res.json(await sincronizar(cfg));
  } catch (e) {
    if (e.status) throw e;
    check(false, `Não foi possível atualizar pelo Asaas: ${e.message}`, 502);
  }
});

// ---------- Pagamentos pelo Asaas ----------

// Fatura de cartão: descrição, valor (o que falta pagar), vencimento e quem recebe vêm da fatura e do cartão.
const SQL_PAGAMENTOS = `SELECT * FROM (SELECT p.*,
    CASE WHEN p.cartao_id IS NOT NULL THEN 'Fatura ' || k.nome || COALESCE(' final ' || k.final, '') ELSE l.descricao END AS descricao,
    CASE WHEN p.cartao_id IS NOT NULL THEN COALESCE(NULLIF(f.aberto, 0), p.valor, 0) ELSE l.valor END AS valor_lancamento,
    COALESCE(p.fatura_vencimento, l.vencimento)::text AS vencimento,
    (CASE WHEN p.cartao_id IS NOT NULL THEN f.pago ELSE l.data_pagamento END)::text AS data_pagamento,
    COALESCE(ct.nome, CASE WHEN p.cartao_id IS NOT NULL THEN k.fornecedor ELSE l.contato END) AS contato,
    ct.chave_pix AS chave_pix_atual, ct.tipo_chave_pix AS tipo_chave_pix_atual, cb.nome AS conta_nome
  FROM asaas_pagamentos p JOIN lancamentos l ON l.id = p.lancamento_id
  LEFT JOIN cartoes k ON k.id = p.cartao_id
  LEFT JOIN LATERAL (
    SELECT COALESCE(SUM(x.valor) FILTER (WHERE x.data_pagamento IS NULL), 0)::bigint AS aberto,
      CASE WHEN COUNT(*) > 0 AND bool_and(x.data_pagamento IS NOT NULL) THEN MAX(x.data_pagamento) END AS pago
    FROM lancamentos x WHERE p.cartao_id IS NOT NULL AND x.cartao_id = p.cartao_id AND x.vencimento = p.fatura_vencimento AND x.tipo = 'pagar'
  ) f ON true
  LEFT JOIN contatos ct ON ct.id = CASE WHEN p.cartao_id IS NOT NULL THEN k.contato_id ELSE l.contato_id END
  JOIN contas_bancarias cb ON cb.id = p.conta_bancaria_id) z`;

// Os pagamentos em andamento e os concluídos nos últimos 30 dias.
asaasRouter.get('/asaas/pagamentos', async (req, res) => {
  res.json(await all(
    `${SQL_PAGAMENTOS} WHERE z.empresa_id = :eid AND (z.status <> 'pago' OR z.data_pagamento IS NULL OR z.data_pagamento::date >= CURRENT_DATE - 30) ORDER BY z.vencimento, z.lancamento_id`,
    { eid: req.eid },
  ));
});

async function lancamentoParaPagar(eid, lancamentoId) {
  const l = await get(
    `SELECT l.id, l.tipo, l.valor, l.vencimento, l.descricao, l.data_pagamento, ct.chave_pix, ct.tipo_chave_pix, COALESCE(ct.nome, l.contato) AS contato
     FROM lancamentos l LEFT JOIN contatos ct ON ct.id = l.contato_id WHERE l.id = :id AND l.empresa_id = :eid`,
    { id: lancamentoId, eid },
  );
  check(l && l.tipo === 'pagar', 'Conta a pagar não encontrada.', 404);
  check(!l.data_pagamento, 'Esta conta já está paga.', 409);
  check(l.chave_pix && l.tipo_chave_pix, `Cadastre a chave Pix de ${l.contato ?? 'o fornecedor'} (Clientes e fornecedores) antes de pagar pelo Asaas.`);
  return l;
}

/**
 * Fatura do cartão: um Pix só, com o total das compras em aberto da fatura, para quem recebe a fatura (o fornecedor
 * cadastrado no cartão — por ex. o dono do cartão, que paga o banco). As compras seguem com a categoria de cada uma;
 * a baixa vem pela conciliação ("vários lançamentos"), como nos outros pagamentos pelo Asaas.
 */
async function faturaParaPagar(eid, cartaoId, vencimento) {
  const k = await get(
    `SELECT k.*, ct.chave_pix, ct.tipo_chave_pix, COALESCE(ct.nome, k.fornecedor) AS contato
     FROM cartoes k LEFT JOIN contatos ct ON ct.id = k.contato_id WHERE k.id = :id AND k.empresa_id = :eid`,
    { id: cartaoId, eid },
  );
  check(k, 'Cartão não encontrado.', 404);
  const f = await get(
    `SELECT MIN(id) AS primeira, COALESCE(SUM(valor), 0)::bigint AS valor, COUNT(*)::int AS n FROM lancamentos
     WHERE empresa_id = :eid AND cartao_id = :k AND tipo = 'pagar' AND vencimento = :v AND data_pagamento IS NULL`,
    { eid, k: k.id, v: vencimento },
  );
  check(f.n > 0, 'Esta fatura não tem compras em aberto.', 409);
  check(k.contato_id, `Informe no cadastro do cartão ${k.nome} quem recebe o pagamento da fatura.`);
  check(k.chave_pix && k.tipo_chave_pix, `Cadastre a chave Pix de ${k.contato} (Clientes e fornecedores) antes de pagar pelo Asaas.`);
  const [y, m, d] = vencimento.split('-');
  return {
    id: Number(f.primeira), valor: Number(f.valor), vencimento, chave_pix: k.chave_pix, tipo_chave_pix: k.tipo_chave_pix, contato: k.contato,
    descricao: `Fatura ${k.nome}${k.final ? ` final ${k.final}` : ''} - vence ${d}/${m}/${y}`,
  };
}

// Preparar: só marca no FinVision (nada vai ao Asaas). Qualquer membro pode preparar.
// Conta a pagar: { lancamento_id }. Fatura de cartão: { cartao_id, vencimento } (ou o lancamento_id de uma fatura já preparada).
asaasRouter.post('/asaas/pagamentos', async (req, res) => {
  const contaId = idParam(req.body.conta_bancaria_id);
  const cfg = await configDaConta(contaId, req.eid);
  check(cfg?.pagamentos, 'Esta conta não está liberada para pagamentos pelo Asaas.');
  let lid = req.body.lancamento_id ? idParam(req.body.lancamento_id) : null;
  let fatura = null;
  const jaFatura = lid ? await get('SELECT cartao_id, fatura_vencimento::text AS venc FROM asaas_pagamentos WHERE lancamento_id = :l AND empresa_id = :eid AND cartao_id IS NOT NULL', { l: lid, eid: req.eid }) : null;
  if (req.body.cartao_id || jaFatura) {
    const cartaoId = jaFatura ? Number(jaFatura.cartao_id) : idParam(req.body.cartao_id);
    const venc = jaFatura ? jaFatura.venc : req.body.vencimento;
    check(isDate(venc), 'Vencimento da fatura inválido.');
    const pf = await faturaParaPagar(req.eid, cartaoId, venc);
    // Mesma fatura preparada antes: reaproveita a linha (não cria outra).
    const existente = await get('SELECT lancamento_id FROM asaas_pagamentos WHERE empresa_id = :eid AND cartao_id = :k AND fatura_vencimento = :v', { eid: req.eid, k: cartaoId, v: venc });
    lid = existente ? Number(existente.lancamento_id) : pf.id;
    fatura = { k: cartaoId, v: venc };
  } else {
    check(lid, 'Escolha a conta a pagar.');
    await lancamentoParaPagar(req.eid, lid);
  }
  const atual = await get('SELECT status FROM asaas_pagamentos WHERE lancamento_id = :l', { l: lid });
  check(!atual || !['enviado', 'pago'].includes(atual.status), 'Este pagamento já foi enviado ao Asaas.', 409);
  await all(
    `INSERT INTO asaas_pagamentos (lancamento_id, empresa_id, conta_bancaria_id, status, cartao_id, fatura_vencimento) VALUES (:l, :eid, :c, 'preparado', :k, :fv)
     ON CONFLICT (lancamento_id) DO UPDATE SET conta_bancaria_id = excluded.conta_bancaria_id, status = 'preparado', transfer_id = NULL,
       cartao_id = excluded.cartao_id, fatura_vencimento = excluded.fatura_vencimento,
       valor = NULL, data_envio = NULL, status_asaas = NULL, autorizado = NULL, erro = NULL, enviado_em = NULL, enviado_por = NULL, preparado_em = now()`,
    { l: lid, eid: req.eid, c: contaId, k: fatura?.k ?? null, fv: fatura?.v ?? null },
  );
  res.status(201).json({ ok: true, lancamento_id: lid });
});

asaasRouter.delete('/asaas/pagamentos/:lid', async (req, res) => {
  const r = await get(
    `DELETE FROM asaas_pagamentos WHERE lancamento_id = :l AND empresa_id = :eid AND status IN ('preparado', 'falhou', 'cancelado') RETURNING 1`,
    { l: idParam(req.params.lid), eid: req.eid },
  );
  check(r, 'Só dá para tirar um pagamento que ainda não foi enviado (ou que falhou ou foi cancelado).', 409);
  res.json({ ok: true });
});

// O OK: cria a transferência no Asaas com o valor e a chave Pix de agora, agendada (espera o token lá). Só o dono.
asaasRouter.post('/asaas/pagamentos/:lid/enviar', async (req, res) => {
  check(req.papel === 'dono', 'Só o dono pode enviar pagamentos ao Asaas.', 403);
  const lid = idParam(req.params.lid);
  const pg = await get('SELECT * FROM asaas_pagamentos WHERE lancamento_id = :l AND empresa_id = :eid', { l: lid, eid: req.eid });
  check(pg, 'Prepare o pagamento antes de enviar.', 404);
  check(pg.status === 'preparado', 'Este pagamento não está aguardando envio.', 409);
  const cfg = await configDaConta(pg.conta_bancaria_id, req.eid);
  check(cfg?.pagamentos, 'Esta conta não está liberada para pagamentos pelo Asaas.');
  const l = pg.cartao_id ? await faturaParaPagar(req.eid, Number(pg.cartao_id), String(pg.fatura_vencimento).slice(0, 10)) : await lancamentoParaPagar(req.eid, lid);
  const chave = await lerChave(cfg.conta_bancaria_id);
  check(chave, 'Esta conta ainda não tem a chave de API do Asaas.');
  const data = l.vencimento > hoje() ? l.vencimento : hoje();
  // Marca como enviado antes de chamar o Asaas: dois cliques não criam duas transferências.
  const trava = await get(
    `UPDATE asaas_pagamentos SET status = 'enviado', enviado_em = now(), enviado_por = :u WHERE lancamento_id = :l AND status = 'preparado' RETURNING 1`,
    { l: lid, u: req.userId },
  );
  check(trava, 'Este pagamento já está sendo enviado.', 409);
  let t;
  try {
    t = await asaas(chave, '/transfers', {}, {
      method: 'POST',
      body: {
        value: l.valor / 100, operationType: 'PIX', pixAddressKey: l.chave_pix, pixAddressKeyType: l.tipo_chave_pix,
        scheduleDate: data, description: String(l.descricao ?? '').slice(0, 140), externalReference: `finvision:${lid}`,
      },
    });
  } catch (e) {
    await all(
      "UPDATE asaas_pagamentos SET status = 'preparado', enviado_em = NULL, enviado_por = NULL, erro = :e WHERE lancamento_id = :l",
      { l: lid, e: String(e.message).slice(0, 300) },
    );
    check(false, `O Asaas não aceitou a transferência: ${e.message}`, 502);
  }
  await all(
    `UPDATE asaas_pagamentos SET transfer_id = :t, valor = :v, data_envio = :d, chave_pix = :ch, tipo_chave_pix = :tc, status_asaas = :sa,
       autorizado = :au, erro = NULL WHERE lancamento_id = :l`,
    { t: t.id, v: l.valor, d: data, ch: l.chave_pix, tc: l.tipo_chave_pix, sa: t.status ?? null, au: typeof t.authorized === 'boolean' ? t.authorized : null, l: lid },
  );
  if (t.status && t.status !== 'PENDING') await transaction(() => aplicarTransferencia(cfg, t));
  res.json({ ok: true, aguardando_token: t.authorized === false, status: t.status });
});

// Cancela no Asaas uma transferência que ainda não foi feita; o pagamento pode ser preparado de novo.
asaasRouter.post('/asaas/pagamentos/:lid/cancelar', async (req, res) => {
  check(req.papel === 'dono', 'Só o dono pode cancelar pagamentos no Asaas.', 403);
  const lid = idParam(req.params.lid);
  const pg = await get('SELECT * FROM asaas_pagamentos WHERE lancamento_id = :l AND empresa_id = :eid', { l: lid, eid: req.eid });
  check(pg?.status === 'enviado' && pg.transfer_id, 'Só dá para cancelar um pagamento enviado e ainda não concluído.', 409);
  const chave = await lerChave(pg.conta_bancaria_id);
  try {
    await asaas(chave, `/transfers/${encodeURIComponent(pg.transfer_id)}/cancel`, {}, { method: 'DELETE' });
  } catch (e) {
    check(false, `O Asaas não cancelou: ${e.message}`, 502);
  }
  await all("UPDATE asaas_pagamentos SET status = 'cancelado', status_asaas = 'CANCELLED', erro = NULL WHERE lancamento_id = :l", { l: lid });
  res.json({ ok: true });
});

// ---------- Webhook (público; protegido pelo token da conta) ----------
// O Asaas manda o token cadastrado no cabeçalho asaas-access-token. Responde 200 rápido mesmo quando ignora o evento,
// porque erros seguidos fazem o Asaas pausar a fila de webhooks.
export async function webhookAsaas(req, res) {
  const contaId = Number(req.params.conta);
  const cfg = Number.isInteger(contaId) ? await configDaConta(contaId) : null;
  const token = String(req.get('asaas-access-token') ?? '');
  const esperado = cfg ? String(cfg.webhook_token) : '';
  const ok = cfg && token.length === esperado.length && timingSafeEqual(Buffer.from(token), Buffer.from(esperado));
  if (!ok) return res.status(401).json({ erro: 'Token inválido.' });
  const { event, payment, transfer } = req.body ?? {};
  const evento = String(event ?? '');
  try {
    if (evento.startsWith('TRANSFER_') && transfer?.id) {
      // Vale mesmo com a leitura pausada: um pagamento enviado precisa receber a baixa.
      return res.json({ ok: true, resultado: await transaction(() => aplicarTransferencia(cfg, transfer)) });
    }
    if (!cfg.ativo || !payment?.id || !evento.startsWith('PAYMENT_')) return res.json({ ok: true, ignorado: true });
    const chave = await lerChave(cfg.conta_bancaria_id);
    if (!chave) return res.json({ ok: true, ignorado: true });
    const r = await transaction(() => aplicarCobranca(cfg, payment, new Map(), chave, evento === 'PAYMENT_DELETED'));
    res.json({ ok: true, resultado: r });
  } catch (e) {
    console.error('webhook asaas:', e.message);
    res.status(500).json({ erro: 'Falha ao processar.' });
  }
}
