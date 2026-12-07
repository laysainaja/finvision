import express from 'express';
import { all, get, hoje } from './db.js';
import { check, isDate, optId, addMonths, addDays, diffDays } from './util.js';

export const relatoriosRouter = express.Router({ mergeParams: true });

/** Filtro SQL (categorias com alias "c") que deixa de fora transferências e empréstimos: não são receita nem despesa. */
export const DENTRO_DO_RESULTADO = "COALESCE(c.dre, '') <> 'fora_resultado'";
/**
 * Para as análises (recebimentos, pagamentos, por cliente/fornecedor, centro de custo): tudo o que entra e sai,
 * inclusive aportes, reserva e empréstimos. Só ficam de fora as transferências entre contas próprias (se anulam).
 * A DRE (e a margem, que sai dela) continua com DENTRO_DO_RESULTADO.
 */
export const SEM_TRANSFERENCIA = "l.transferencia_id IS NULL AND COALESCE(c.nome, '') !~* '^transfer'";

// ---------- Período e regime ----------

/** Lista de meses 'YYYY-MM' entre duas datas (inclusive). */
function mesesEntre(de, ate) {
  const meses = [];
  for (let m = de.slice(0, 8) + '01'; m <= ate; m = addMonths(m, 1)) {
    meses.push(m.slice(0, 7));
    check(meses.length <= 36, 'Escolha um período de até 36 meses.');
  }
  return meses;
}

/** "comMeses: false" quando não precisa da lista de meses (ex.: lançamentos de um cliente desde o começo). */
function lerPeriodo(q, { comMeses = true } = {}) {
  const h = hoje();
  const fimMesAtual = addDays(addMonths(h.slice(0, 8) + '01', 1), -1);
  const ate = isDate(q.ate) ? q.ate : fimMesAtual;
  const de = isDate(q.de) ? q.de : addMonths(ate.slice(0, 8) + '01', -11); // últimos 12 meses
  check(de <= ate, 'A data inicial deve ser anterior à final.');
  // Caixa: o que foi pago/recebido, na data do pagamento. Competência: tudo, pela data de vencimento.
  const regime = q.regime === 'competencia' ? 'competencia' : 'caixa';
  return { de, ate, regime, meses: comMeses ? mesesEntre(de, ate) : [], contaId: optId(q.conta_id) };
}

/** Valores agrupados por mês e pela chave pedida, já no regime escolhido. "filtro": o que entra (padrão: só o resultado, como na DRE). */
function movimentos({ eid, de, ate, regime, contaId }, chave, filtro = DENTRO_DO_RESULTADO) {
  const data = regime === 'caixa' ? 'l.data_pagamento' : 'l.vencimento';
  const valor = regime === 'caixa' ? 'l.valor_pago' : 'COALESCE(l.valor_pago, l.valor)';
  return all(
    `SELECT l.tipo, to_char(${data}, 'YYYY-MM') AS mes, ${chave} AS chave, SUM(${valor})::bigint AS valor
     FROM lancamentos l LEFT JOIN categorias c ON c.id = l.categoria_id LEFT JOIN contatos ct ON ct.id = l.contato_id
     WHERE l.empresa_id = :eid AND ${data} BETWEEN :de AND :ate AND ${filtro} ${contaId ? 'AND l.conta_bancaria_id = :conta' : ''}
     GROUP BY 1, 2, 3`,
    { eid, de, ate, ...(contaId && { conta: contaId }) },
  );
}

const somaMeses = (meses) => Object.fromEntries(meses.map((m) => [m, 0]));

// ---------- DRE gerencial ----------

const GRUPOS_DRE = [
  { id: 'receita_bruta', nome: 'Receita bruta', sinal: 1 },
  { id: 'deducao', nome: '(−) Deduções e impostos sobre o faturamento', sinal: -1 },
  { id: '=receita_liquida', nome: '= Receita líquida', soma: ['receita_bruta', 'deducao'] },
  { id: 'custo', nome: '(−) Custos (mercadorias e serviços)', sinal: -1 },
  { id: '=lucro_bruto', nome: '= Lucro bruto', soma: ['receita_bruta', 'deducao', 'custo'] },
  { id: 'despesa_operacional', nome: '(−) Despesas operacionais', sinal: -1 },
  { id: '=resultado_operacional', nome: '= Resultado operacional', soma: ['receita_bruta', 'deducao', 'custo', 'despesa_operacional'] },
  { id: 'receita_financeira', nome: '(+) Receitas financeiras', sinal: 1 },
  { id: 'despesa_financeira', nome: '(−) Despesas financeiras', sinal: -1 },
  { id: 'outra_receita', nome: '(+) Outras receitas', sinal: 1 },
  { id: 'outra_despesa', nome: '(−) Outras despesas', sinal: -1 },
  { id: '=resultado_liquido', nome: '= Resultado líquido', soma: ['receita_bruta', 'deducao', 'custo', 'despesa_operacional', 'receita_financeira', 'despesa_financeira', 'outra_receita', 'outra_despesa'] },
];

relatoriosRouter.get('/relatorios/dre', async (req, res) => {
  const p = lerPeriodo(req.query);
  const linhas = await movimentos({ eid: req.eid, ...p }, `json_build_array(COALESCE(l.categoria_id, 0), COALESCE(c.nome, 'Sem categoria'), COALESCE(c.dre, ''))::text`);

  // Agrupa por linha da DRE e, dentro dela, por categoria. Receitas entram positivas, despesas negativas.
  const grupos = new Map(GRUPOS_DRE.filter((g) => !g.soma).map((g) => [g.id, { valores: somaMeses(p.meses), categorias: new Map() }]));
  for (const r of linhas) {
    const [catNum, nome, dreCat] = JSON.parse(r.chave);
    const catId = String(catNum);
    const receita = r.tipo === 'receber';
    const grupo = grupos.has(dreCat) ? dreCat : receita ? 'receita_bruta' : 'despesa_operacional';
    const v = receita ? r.valor : -r.valor;
    const g = grupos.get(grupo);
    g.valores[r.mes] += v;
    if (!g.categorias.has(catId)) g.categorias.set(catId, { id: Number(catId) || null, nome, valores: somaMeses(p.meses) });
    g.categorias.get(catId).valores[r.mes] += v;
  }

  const total = (valores) => Object.values(valores).reduce((s, v) => s + v, 0);
  const receitaBruta = total(grupos.get('receita_bruta').valores);
  const av = (t) => (receitaBruta ? Math.round((t / receitaBruta) * 10000) / 100 : null);
  const resultado = [];
  for (const g of GRUPOS_DRE) {
    if (g.soma) {
      const valores = somaMeses(p.meses);
      for (const id of g.soma) for (const m of p.meses) valores[m] += grupos.get(id).valores[m];
      const t = total(valores);
      resultado.push({ id: g.id.slice(1), nome: g.nome, tipo: 'resultado', valores, total: t, av: av(t) });
      continue;
    }
    const dados = grupos.get(g.id);
    const t = total(dados.valores);
    const categorias = [...dados.categorias.values()]
      .map((c) => ({ ...c, total: total(c.valores), av: av(total(c.valores)) }))
      .sort((a, b) => Math.abs(b.total) - Math.abs(a.total));
    resultado.push({ id: g.id, nome: g.nome, tipo: 'grupo', valores: dados.valores, total: t, av: av(t), categorias });
  }
  res.json({ de: p.de, ate: p.ate, regime: p.regime, meses: p.meses, linhas: resultado });
});

// ---------- Análise de recebimentos / pagamentos ----------

/**
 * Como cada linha da análise é agrupada. Por cliente/fornecedor: pelo cadastro (o mesmo cliente escrito de jeitos
 * diferentes soma junto). Por centro de custo: pelo texto do lançamento; vazio vira "Sem centro de custo".
 */
function chaveAnalise(q) {
  const tipo = q.tipo === 'pagar' ? 'pagar' : 'receber';
  const agrupar = ['categoria', 'contato', 'centro'].includes(q.agrupar) ? q.agrupar : 'categoria';
  const chave = agrupar === 'categoria' ? `COALESCE(c.nome, 'Sem categoria')`
    : agrupar === 'centro' ? `COALESCE(NULLIF(trim(l.centro_custo), ''), 'Sem centro de custo')`
    : `COALESCE(ct.nome, NULLIF(trim(l.contato), ''), 'Sem ${tipo === 'receber' ? 'cliente' : 'fornecedor'} informado')`;
  return { tipo, agrupar, chave };
}

// Os lançamentos que formam uma linha da análise (ao clicar na categoria ou no cliente/fornecedor).
relatoriosRouter.get('/relatorios/analise/lancamentos', async (req, res) => {
  const p = lerPeriodo(req.query, { comMeses: false });
  const { tipo, chave } = chaveAnalise(req.query);
  check(typeof req.query.nome === 'string' && req.query.nome, 'Informe a linha da análise.');
  const mes = /^\d{4}-\d{2}$/.test(req.query.mes ?? '') ? req.query.mes : null;
  const tipoReceita = TIPOS_RECEITA_RELATORIO.includes(req.query.tipo_receita) ? req.query.tipo_receita : null;
  const semAvulsa = req.query.tipo_receita === 'sem_avulsa'; // LTV por cliente: o que entra no LTV
  const data = p.regime === 'caixa' ? 'l.data_pagamento' : 'l.vencimento';
  const valor = p.regime === 'caixa' ? 'l.valor_pago' : 'COALESCE(l.valor_pago, l.valor)';
  res.json(await all(
    `SELECT l.id, ${data} AS data, l.descricao, COALESCE(ct.nome, l.contato) AS contato, c.nome AS categoria, cb.nome AS conta,
       ${valor} AS valor, l.data_pagamento, l.vencimento, l.juros, l.multa, l.desconto
     FROM lancamentos l LEFT JOIN categorias c ON c.id = l.categoria_id LEFT JOIN contatos ct ON ct.id = l.contato_id
       LEFT JOIN contas_bancarias cb ON cb.id = l.conta_bancaria_id
     WHERE l.empresa_id = :eid AND l.tipo = :tipo AND ${data} BETWEEN :de AND :ate AND ${SEM_TRANSFERENCIA} AND ${chave} = :nome
       ${mes ? `AND to_char(${data}, 'YYYY-MM') = :mes` : ''} ${p.contaId ? 'AND l.conta_bancaria_id = :conta' : ''}
       ${tipoReceita ? `AND ${TIPO_RECEITA_SQL} = :tipo_receita` : ''} ${semAvulsa ? `AND ${TIPO_RECEITA_SQL} <> 'avulsa'` : ''}
     ORDER BY ${data}, l.id LIMIT 2000`,
    { eid: req.eid, tipo, de: p.de, ate: p.ate, nome: req.query.nome, ...(mes && { mes }), ...(p.contaId && { conta: p.contaId }), ...(tipoReceita && { tipo_receita: tipoReceita }) },
  ));
});

// ---------- Receita por tipo (nova venda, recorrente, avulsa) ----------
// Mesmo critério da análise de recebimentos (entra tudo, menos transferências). Sem tipo = aportes, reembolsos etc.
const TIPOS_RECEITA_RELATORIO = ['nova', 'recorrente', 'avulsa', 'sem'];
const TIPO_RECEITA_SQL = `COALESCE(l.tipo_receita, 'sem')`;

relatoriosRouter.get('/relatorios/receita-tipo', async (req, res) => {
  const p = lerPeriodo(req.query);
  const { chave: cliente } = chaveAnalise({ tipo: 'receber', agrupar: 'contato' });
  const linhas = (await movimentos({ eid: req.eid, ...p }, `json_build_array(${TIPO_RECEITA_SQL}, ${cliente})::text`, SEM_TRANSFERENCIA))
    .filter((r) => r.tipo === 'receber');
  const tipos = new Map(TIPOS_RECEITA_RELATORIO.map((t) => [t, { tipo: t, valores: somaMeses(p.meses), total: 0, clientes: new Map() }]));
  const totais = somaMeses(p.meses);
  for (const r of linhas) {
    const [t, nome] = JSON.parse(r.chave);
    const g = tipos.get(t) ?? tipos.get('sem');
    const v = Number(r.valor);
    g.valores[r.mes] += v;
    g.total += v;
    totais[r.mes] += v;
    if (!g.clientes.has(nome)) g.clientes.set(nome, { nome, valores: somaMeses(p.meses), total: 0 });
    const c = g.clientes.get(nome);
    c.valores[r.mes] += v;
    c.total += v;
  }
  const total = Object.values(totais).reduce((s, v) => s + v, 0);
  const av = (v) => (total ? Math.round((v / total) * 10000) / 100 : 0);
  res.json({
    de: p.de, ate: p.ate, regime: p.regime, meses: p.meses, totais, total,
    tipos: [...tipos.values()].map((g) => ({
      ...g, av: av(g.total),
      clientes: [...g.clientes.values()].map((c) => ({ ...c, av: av(c.total) })).sort((a, b) => b.total - a.total),
    })),
  });
});

relatoriosRouter.get('/relatorios/analise', async (req, res) => {
  const p = lerPeriodo(req.query);
  const { tipo, agrupar, chave } = chaveAnalise(req.query);
  const linhas = (await movimentos({ eid: req.eid, ...p }, chave, SEM_TRANSFERENCIA)).filter((r) => r.tipo === tipo);

  const itens = new Map();
  const totais = somaMeses(p.meses);
  for (const r of linhas) {
    if (!itens.has(r.chave)) itens.set(r.chave, { nome: r.chave, valores: somaMeses(p.meses), total: 0 });
    const it = itens.get(r.chave);
    it.valores[r.mes] += r.valor;
    it.total += r.valor;
    totais[r.mes] += r.valor;
  }
  const totalGeral = Object.values(totais).reduce((s, v) => s + v, 0);
  const lista = [...itens.values()]
    .map((i) => ({ ...i, av: totalGeral ? Math.round((i.total / totalGeral) * 10000) / 100 : 0 }))
    .sort((a, b) => b.total - a.total);
  res.json({ de: p.de, ate: p.ate, regime: p.regime, tipo, agrupar, meses: p.meses, itens: lista, totais, total: totalGeral });
});

// ---------- Contas vencidas (inadimplência) por faixa de atraso ----------

const FAIXAS = [
  { id: 'ate30', nome: '1 a 30 dias', max: 30 },
  { id: 'ate60', nome: '31 a 60 dias', max: 60 },
  { id: 'ate90', nome: '61 a 90 dias', max: 90 },
  { id: 'mais90', nome: 'Mais de 90 dias', max: Infinity },
];

// ---------- Relatório do mês (o que já foi realizado) ----------
// Receitas e despesas pagas/recebidas no período (toda despesa conta, como no Forecast; transferências entre contas
// próprias ficam de fora porque se anulam), receita por cliente e pagamentos por categoria.
relatoriosRouter.get('/relatorios/mensal', async (req, res) => {
  check(isDate(req.query.de) && isDate(req.query.ate) && req.query.de <= req.query.ate, 'Período inválido.');
  const p = { eid: req.eid, de: req.query.de, ate: req.query.ate };
  // Opção da empresa: receita só de nova venda (recorrente e avulsa ficam fora das receitas, do total e da receita por cliente).
  // e a análise de pagamentos por centro de custo em vez de categoria (configuração da empresa).
  const cfg = await get('SELECT semanal_so_nova_venda AS nova, semanal_pagamentos_por AS por, semanal_mostrar_caixa AS caixa FROM empresas WHERE id = :eid', { eid: req.eid });
  const soNova = !!cfg?.nova;
  const porCentro = cfg?.por === 'centro_custo';
  const receitaFiltro = soNova ? "AND (l.tipo <> 'receber' OR l.tipo_receita = 'nova')" : '';
  // Por centro de custo, pagamento sem centro fica fora de tudo (análise, despesas e total), para os números baterem.
  const despesaFiltro = porCentro ? "AND (l.tipo <> 'pagar' OR NULLIF(trim(l.centro_custo), '') IS NOT NULL)" : '';
  // Sem transferências e sem a categoria "Antecipação" (entra e sai o mesmo valor: só inflaria receitas e despesas).
  // O saldo em caixa continua com tudo, porque é o dinheiro real das contas.
  const base = `FROM lancamentos l LEFT JOIN categorias c ON c.id = l.categoria_id LEFT JOIN contatos ct ON ct.id = l.contato_id
    WHERE l.empresa_id = :eid AND l.data_pagamento BETWEEN :de AND :ate AND l.transferencia_id IS NULL
      AND COALESCE(c.nome, '') !~* '^\\s*antecipa(ç|c)(ã|a)o\\s*$' ${receitaFiltro} ${despesaFiltro}`;
  // Caixa e inadimplência na data de referência: o fim do período (ou hoje, se o período ainda não acabou).
  const h = hoje();
  const ref = p.ate < h ? p.ate : h;
  const [totais, clientes, pagamentos, contas, vencidos] = await Promise.all([
    get(`SELECT COALESCE(SUM(CASE WHEN l.tipo = 'receber' THEN l.valor_pago END), 0)::bigint AS receitas,
           COALESCE(SUM(CASE WHEN l.tipo = 'pagar' THEN l.valor_pago END), 0)::bigint AS despesas,
           COUNT(*) FILTER (WHERE l.tipo = 'receber')::int AS n_receitas, COUNT(*) FILTER (WHERE l.tipo = 'pagar')::int AS n_despesas ${base}`, p),
    all(`SELECT COALESCE(ct.nome, NULLIF(trim(l.contato), ''), 'Sem cliente informado') AS nome, SUM(l.valor_pago)::bigint AS total, COUNT(*)::int AS n
         ${base} AND l.tipo = 'receber' GROUP BY 1 ORDER BY 2 DESC`, p),
    all(`SELECT ${porCentro ? 'trim(l.centro_custo)' : "COALESCE(c.nome, 'Sem categoria')"} AS nome,
           SUM(l.valor_pago)::bigint AS total, COUNT(*)::int AS n
         ${base} AND l.tipo = 'pagar' GROUP BY 1 ORDER BY 2 DESC`, p),
    all(`SELECT cb.nome, (cb.saldo_inicial + COALESCE((
           SELECT SUM(CASE WHEN l.tipo = 'receber' THEN l.valor_pago ELSE -l.valor_pago END) FROM lancamentos l
           WHERE l.conta_bancaria_id = cb.id AND l.data_pagamento BETWEEN cb.data_saldo_inicial AND :ref), 0))::bigint AS saldo
         FROM contas_bancarias cb WHERE cb.empresa_id = :eid AND cb.ativa = 1 ORDER BY cb.nome`, { eid: req.eid, ref }),
    // Recebimentos vencidos até a referência que ainda não tinham sido pagos nela (pagos depois também contam).
    all(`SELECT COALESCE(ct.nome, NULLIF(trim(l.contato), ''), 'Sem cliente informado') AS nome, l.vencimento, l.valor
         FROM lancamentos l LEFT JOIN contatos ct ON ct.id = l.contato_id
         WHERE l.empresa_id = :eid AND l.tipo = 'receber' AND l.vencimento < :ref AND (l.data_pagamento IS NULL OR l.data_pagamento > :ref)
         ORDER BY l.vencimento`, { eid: req.eid, ref }),
  ]);
  const inad = new Map();
  for (const l of vencidos) {
    if (!inad.has(l.nome)) inad.set(l.nome, { nome: l.nome, total: 0, n: 0, maior_atraso: 0 });
    const c = inad.get(l.nome);
    c.total += l.valor;
    c.n++;
    c.maior_atraso = Math.max(c.maior_atraso, diffDays(ref, l.vencimento));
  }
  res.json({
    de: p.de, ate: p.ate, so_nova_venda: soNova, pagamentos_por: porCentro ? 'centro_custo' : 'categoria', ...totais, total: totais.receitas - totais.despesas, clientes, pagamentos,
    referencia: ref, caixa: contas.reduce((s, c) => s + c.saldo, 0), contas, mostrar_caixa: cfg?.caixa !== false,
    inadimplencia: vencidos.reduce((s, l) => s + l.valor, 0), inadimplentes: [...inad.values()].sort((a, b) => b.total - a.total),
  });
});

// Liga/desliga, para a empresa, "receita só de nova venda" no relatório semanal.
relatoriosRouter.put('/relatorios/mensal/config', async (req, res) => {
  check(typeof req.body.so_nova_venda === 'boolean', 'Informe se a receita conta só nova venda.');
  await all('UPDATE empresas SET semanal_so_nova_venda = :v WHERE id = :eid', { v: req.body.so_nova_venda, eid: req.eid });
  res.json({ so_nova_venda: req.body.so_nova_venda });
});

relatoriosRouter.get('/relatorios/vencidos', async (req, res) => {
  const h = hoje();
  const tipo = req.query.tipo === 'pagar' ? 'pagar' : 'receber';
  const abertos = await all(
    `SELECT l.id, l.descricao, COALESCE(ct.nome, l.contato) AS contato, l.vencimento, l.valor, l.parcela, l.total_parcelas, c.nome AS categoria_nome
     FROM lancamentos l LEFT JOIN categorias c ON c.id = l.categoria_id LEFT JOIN contatos ct ON ct.id = l.contato_id
     WHERE l.empresa_id = :eid AND l.tipo = :tipo AND l.data_pagamento IS NULL AND l.vencimento < :hoje
     ORDER BY l.vencimento`,
    { eid: req.eid, tipo, hoje: h },
  );
  const totais = Object.fromEntries(FAIXAS.map((f) => [f.id, 0]));
  const porContato = new Map();
  for (const l of abertos) {
    const dias = diffDays(h, l.vencimento);
    const faixa = FAIXAS.find((f) => dias <= f.max).id;
    totais[faixa] += l.valor;
    const nome = l.contato?.trim() || `Sem ${tipo === 'receber' ? 'cliente' : 'fornecedor'} informado`;
    if (!porContato.has(nome)) porContato.set(nome, { nome, ...Object.fromEntries(FAIXAS.map((f) => [f.id, 0])), total: 0, qtd: 0, maior_atraso: 0, lancamentos: [] });
    const c = porContato.get(nome);
    c[faixa] += l.valor;
    c.total += l.valor;
    c.qtd += 1;
    c.maior_atraso = Math.max(c.maior_atraso, dias);
    c.lancamentos.push({ ...l, dias });
  }
  res.json({
    hoje: h,
    tipo,
    faixas: FAIXAS.map(({ id, nome }) => ({ id, nome })),
    totais,
    total: Object.values(totais).reduce((s, v) => s + v, 0),
    contatos: [...porContato.values()].sort((a, b) => b.total - a.total),
  });
});
