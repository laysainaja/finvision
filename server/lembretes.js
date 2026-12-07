// Lembrete diário de contas a pagar por e-mail (mesma ideia do FinVision Pessoal). Todo dia às 8h (agendador da Vercel,
// ver vercel.json), cada empresa com o lembrete ligado manda para as pessoas da equipe (tabela membros) as contas a pagar
// vencidas e as que vencem nos próximos dias. Um envio por pessoa, por empresa, por dia (tabela lembretes_enviados):
// chamar a rotina mais de uma vez no mesmo dia não manda e-mail repetido. Dias sem contas não geram e-mail.
import { all, get, hoje } from './db.js';
import { addDays } from './util.js';
import { enviarEmail, emailLembrete, emailConfigurado } from './email.js';

const LINK = (process.env.APP_URL || 'https://finvision-focus-ebd6.vercel.app').replace(/\/$/, '') + '/';
const brl = (centavos) => new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(centavos / 100);
const dataBR = (d) => `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;
export const diasDoLembrete = (n) => Math.min(15, Math.max(1, Number(n) || 3));

/**
 * Contas a pagar em aberto que já venceram ou vencem até hoje + `dias`. Compras no cartão de crédito viram uma linha só
 * por fatura ("Fatura do cartão X"); transferências entre contas próprias ficam de fora. Valores em centavos.
 */
export async function contasDaEmpresa(eid, dia, dias) {
  const linhas = await all(
    `SELECT l.vencimento::text AS data, l.descricao, COALESCE(ct.nome, l.contato) AS contato,
       l.valor, l.cartao_id, ca.nome AS cartao
     FROM lancamentos l
     LEFT JOIN contatos ct ON ct.id = l.contato_id
     LEFT JOIN cartoes ca ON ca.id = l.cartao_id
     WHERE l.empresa_id = :eid AND l.tipo = 'pagar' AND l.data_pagamento IS NULL AND l.transferencia_id IS NULL
       AND l.vencimento <= :limite
     ORDER BY l.vencimento, l.descricao`,
    { eid, limite: addDays(dia, dias) },
  );
  const itens = [];
  const faturas = new Map();
  for (const l of linhas) {
    if (l.cartao_id) {
      const k = `${l.cartao_id}|${l.data}`;
      const f = faturas.get(k) ?? { data: l.data, descricao: `Fatura do cartão ${l.cartao ?? ''}`.trim(), valor: 0 };
      f.valor += Number(l.valor);
      faturas.set(k, f);
    } else {
      itens.push({ data: l.data, descricao: l.contato && !l.descricao.includes(l.contato) ? `${l.descricao} · ${l.contato}` : l.descricao, valor: Number(l.valor) });
    }
  }
  itens.push(...faturas.values());
  itens.sort((a, b) => (a.data < b.data ? -1 : a.data > b.data ? 1 : 0));
  return { vencidas: itens.filter((i) => i.data < dia), proximas: itens.filter((i) => i.data >= dia) };
}

/** Quem recebe: as pessoas cadastradas na equipe da empresa (donos e membros) que têm e-mail. */
function destinatarios(eid) {
  return all(
    `SELECT m.user_id, u.email FROM membros m JOIN auth.users u ON u.id = m.user_id
     WHERE m.empresa_id = :eid AND u.email IS NOT NULL ORDER BY u.email`,
    { eid },
  );
}

function montar(empresa, contas, dias) {
  return emailLembrete({ empresa, ...contas, dias, link: LINK, brl, dataBR });
}

/** Rotina diária: percorre as empresas com lembrete ligado e envia um e-mail por pessoa. */
export async function enviarLembretesDoDia() {
  const dia = hoje();
  const resumo = { dia, empresas: 0, enviados: 0, semContas: 0, jaEnviados: 0, falhas: 0, email: emailConfigurado };
  if (!emailConfigurado) return resumo;
  const empresas = await all('SELECT id, nome, lembrete_dias FROM empresas WHERE lembrete_ativo ORDER BY id');
  for (const emp of empresas) {
    resumo.empresas++;
    const dias = diasDoLembrete(emp.lembrete_dias);
    const contas = await contasDaEmpresa(emp.id, dia, dias);
    if (!contas.vencidas.length && !contas.proximas.length) { resumo.semContas++; continue; }
    const m = montar(emp.nome, contas, dias);
    for (const p of await destinatarios(emp.id)) {
      const marcado = await all(
        'INSERT INTO lembretes_enviados (empresa_id, user_id, dia) VALUES (:eid, :u, :dia::date) ON CONFLICT DO NOTHING RETURNING 1',
        { eid: emp.id, u: p.user_id, dia },
      );
      if (!marcado.length) { resumo.jaEnviados++; continue; }
      const r = await enviarEmail({ para: p.email, assunto: m.assunto, html: m.html, texto: m.texto });
      if (r.enviado) resumo.enviados++;
      else {
        resumo.falhas++;
        // Não enviou: libera para a próxima tentativa do dia.
        await all('DELETE FROM lembretes_enviados WHERE empresa_id = :eid AND user_id = :u AND dia = :dia::date', { eid: emp.id, u: p.user_id, dia });
      }
    }
  }
  return resumo;
}

/** Monta o e-mail de hoje de uma empresa sem enviar (prévia na tela). */
export async function previaLembrete(eid) {
  const emp = await get('SELECT nome, lembrete_dias FROM empresas WHERE id = :eid', { eid });
  const dias = diasDoLembrete(emp.lembrete_dias);
  const contas = await contasDaEmpresa(eid, hoje(), dias);
  const vazio = !contas.vencidas.length && !contas.proximas.length;
  return { ...montar(emp.nome, contas, dias), vazio, destinatarios: (await destinatarios(eid)).map((d) => d.email) };
}

/** Envia agora, só para quem pediu, o lembrete da empresa (botão "Enviar um teste para mim"). */
export async function enviarTeste(eid, email) {
  if (!emailConfigurado) return { enviado: false, mensagem: 'O envio de e-mails ainda não está configurado no servidor.' };
  const m = await previaLembrete(eid);
  const r = await enviarEmail({ para: email, assunto: `[Teste] ${m.assunto}`, html: m.html, texto: m.texto });
  return r.enviado
    ? { enviado: true, para: email }
    : { enviado: false, mensagem: 'O servidor de e-mail recusou o envio. Confira as configurações de e-mail na Vercel.' };
}
