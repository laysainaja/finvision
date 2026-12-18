import { useEffect, useMemo, useState } from 'react';
import { api, useApi } from '../lib/api';
import { useEmpresa } from '../lib/empresa';
import { brl, dataBR } from '../lib/format';
import { nomeCartao } from '../lib/cartao';
import type { Cartao, Contato, Fatura, Lancamento, SituacaoFatura } from '../types';
import { Field, Icon, Modal, MoneyInput, StatusBadge, useAcao } from '../components/ui';
import { BaixaModal, LancamentoForm } from '../components/LancamentoForms';
import { PainelPagamentosAsaas, useAsaasPagamentos } from '../components/AsaasPagamentos';

const SITUACAO: Record<SituacaoFatura, { label: string; classe: string }> = {
  aberta: { label: 'Aberta', classe: 'badge-aberto' },
  fechada: { label: 'Fechada', classe: 'badge-aberto' },
  vencida: { label: 'Vencida', classe: 'badge-vencido' },
  paga: { label: 'Paga', classe: 'badge-pago' },
};
const mesAno = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' });

/**
 * Cartão de crédito: cada compra é uma conta a pagar (aparece em Contas a pagar, com categoria) que vence no dia
 * da fatura. Aqui ficam os cartões, as faturas (compras agrupadas pelo vencimento) e o pagamento da fatura de uma vez.
 */
export function Cartoes() {
  const { base, versao, recarregar } = useEmpresa();
  const lista = useApi<Cartao[]>(`${base}/cartoes?v=${versao}`);
  const cartoes = lista.data ?? [];
  const [selecionado, setSelecionado] = useState<number | null>(null);
  const [editando, setEditando] = useState<Cartao | 'novo' | null>(null);
  useEffect(() => {
    if (cartoes.length && !cartoes.some((c) => c.id === selecionado)) setSelecionado((cartoes.find((c) => c.ativo) ?? cartoes[0]).id);
  }, [cartoes, selecionado]);
  const cartao = cartoes.find((c) => c.id === selecionado) ?? null;

  return (
    <>
      <div className="page-header">
        <div>
          <h1>Cartão de crédito</h1>
          <p>Cada compra vira uma conta a pagar que vence no dia da fatura. Aqui você acompanha as faturas e paga de uma vez.</p>
        </div>
        <button className="btn btn-primary" onClick={() => setEditando('novo')}><Icon name="mais" /> Novo cartão</button>
      </div>

      {lista.erro && <div className="card vazio alerta">{lista.erro}</div>}
      {lista.data && !cartoes.length && (
        <div className="card vazio">
          Nenhum cartão cadastrado. Clique em <b>Novo cartão</b> e informe o dia em que a fatura fecha e o dia em que vence.
          Depois, ao lançar uma despesa, escolha o cartão e a data da compra: o vencimento sai sozinho.
        </div>
      )}

      {cartoes.length > 0 && (
        <div className="card">
          <div className="cartoes-extrato" style={{ gridTemplateColumns: `repeat(${Math.min(cartoes.length, 4)}, minmax(0, 1fr))` }}>
            {cartoes.map((c) => (
              <button key={c.id} className={'cartao-extrato' + (c.id === selecionado ? ' ativo' : '')} onClick={() => setSelecionado(c.id)}>
                <span className="kpi-label">{nomeCartao(c)}{!c.ativo && ' · desativado'}</span>
                <span className="cartao-valor num saida">{brl(c.fatura_valor ?? 0)}</span>
                <span className="muted small">Fatura que vence em {c.fatura_vencimento ? dataBR(c.fatura_vencimento) : '—'}</span>
                {c.limite !== null && (
                  <span className="muted small">
                    {/* Disponível = limite − fatura a pagar (as cobranças dos meses seguintes ainda não ocupam o limite). */}
                    Limite {brl(c.limite)} · disponível <b className={c.limite - (c.fatura_valor ?? 0) < 0 ? 'alerta' : ''}>{brl(c.limite - (c.fatura_valor ?? 0))}</b>
                  </span>
                )}
                <span className="muted small">Fecha dia {c.dia_fechamento} · vence dia {c.dia_vencimento}{c.conta_nome ? ` · paga pela ${c.conta_nome}` : ''}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {cartao && <Faturas key={cartao.id} cartao={cartao} onEditar={() => setEditando(cartao)} />}

      {editando && (
        <CartaoForm
          cartao={editando === 'novo' ? null : editando}
          onClose={() => setEditando(null)}
          onSalvo={(id) => { setEditando(null); if (id) setSelecionado(id); recarregar(); }}
        />
      )}
    </>
  );
}

function Faturas({ cartao, onEditar }: { cartao: Cartao; onEditar: () => void }) {
  const { base, versao, recarregar } = useEmpresa();
  const q = useApi<{ fatura_atual: string; faturas: Fatura[] }>(`${base}/cartoes/${cartao.id}/faturas?v=${versao}`);
  const faturas = q.data?.faturas ?? [];
  const [venc, setVenc] = useState<string | null>(null);
  useEffect(() => { if (q.data && (!venc || !faturas.some((f) => f.vencimento === venc))) setVenc(q.data.fatura_atual); }, [q.data, venc, faturas]);
  const fatura = faturas.find((f) => f.vencimento === venc) ?? null;
  const i = faturas.findIndex((f) => f.vencimento === venc);

  const det = useApi<{ compras: Lancamento[] }>(venc ? `${base}/cartoes/${cartao.id}/fatura?vencimento=${venc}&v=${versao}` : null);
  const compras = det.data?.compras ?? [];
  const abertas = useMemo(() => compras.filter((l) => !l.data_pagamento), [compras]);
  // Pagamento parcial divide a compra em partes (a paga e o restante em aberto): na fatura, cada compra é uma linha só.
  const linhas = useMemo(() => {
    const porId = new Map(compras.map((l) => [l.id, l]));
    const raiz = (l: Lancamento) => { let r = l; while (r.restante_de && porId.has(r.restante_de)) r = porId.get(r.restante_de)!; return r; };
    const grupos = new Map<number, Lancamento[]>();
    for (const l of compras) { const r = raiz(l); grupos.set(r.id, [...(grupos.get(r.id) ?? []), l]); }
    return [...grupos.values()].map((partes) => {
      const pagas = partes.filter((p) => p.data_pagamento);
      const aberta = partes.find((p) => !p.data_pagamento) ?? null;
      return {
        principal: partes[0], partes, aberta,
        valor: partes.reduce((s, p) => s + p.valor, 0), // valor da compra (soma das partes)
        pago: pagas.reduce((s, p) => s + (p.valor_pago ?? p.valor), 0),
        falta: partes.filter((p) => !p.data_pagamento).reduce((s, p) => s + p.valor, 0),
        parcial: pagas.length > 0 && !!aberta,
      };
    });
  }, [compras]);
  // Pagamentos da fatura como lançamentos próprios (data em que saiu da conta): um por dia e conta.
  const pagamentos = useMemo(() => {
    const m = new Map<string, { data: string; conta: string | null; contaId: number | null; valor: number; travado: boolean }>();
    for (const l of compras) {
      if (!l.data_pagamento) continue;
      const k = `${l.data_pagamento}|${l.conta_bancaria_id ?? ''}`;
      const p = m.get(k) ?? { data: l.data_pagamento, conta: l.conta_nome, contaId: l.conta_bancaria_id ?? null, valor: 0, travado: false };
      p.valor += l.valor_pago ?? l.valor;
      if ((l as Lancamento & { extrato_id?: number | null }).extrato_id || l.origem_baixa === 'conciliacao') p.travado = true;
      m.set(k, p);
    }
    return [...m.values()].sort((a, b) => a.data.localeCompare(b.data));
  }, [compras]);
  const [nova, setNova] = useState(false);
  const [editar, setEditar] = useState<Lancamento | null>(null);
  const [pagar, setPagar] = useState(false);
  const [pagarAsaas, setPagarAsaas] = useState(false);
  const [corrigir, setCorrigir] = useState<{ data: string; contaId: number | null; conta: string | null; valor: number; travado: boolean } | null>(null);
  const asaas = useAsaasPagamentos();
  // Pix da fatura pelo Asaas (preparado/enviado) desta fatura: aparece aqui, com o OK, como em Contas a pagar.
  const pixFatura = asaas.pagamentos.filter((p) => p.cartao_id === cartao.id && p.vencimento === venc);
  const concluir = () => { setNova(false); setEditar(null); setPagar(false); recarregar(); };

  return (
    <div className="card">
      <div className="toolbar">
        <button className="btn btn-sm" disabled={i <= 0} onClick={() => setVenc(faturas[i - 1].vencimento)} aria-label="Fatura anterior"><Icon name="esquerda" /></button>
        <select className="select input" value={venc ?? ''} onChange={(e) => setVenc(e.target.value)} aria-label="Fatura">
          {faturas.map((f) => <option key={f.vencimento} value={f.vencimento}>Fatura de {mesAno(f.vencimento)} · vence {dataBR(f.vencimento)}</option>)}
        </select>
        <button className="btn btn-sm" disabled={i < 0 || i >= faturas.length - 1} onClick={() => setVenc(faturas[i + 1].vencimento)} aria-label="Próxima fatura"><Icon name="direita" /></button>
        <span style={{ flex: 1 }} />
        <button className="btn" onClick={onEditar}><Icon name="editar" /> Editar cartão</button>
        <button className="btn" onClick={() => setNova(true)}><Icon name="mais" /> Nova compra</button>
        {asaas.contasPagamento.length > 0 && (
          <button className="btn" disabled={!abertas.length || pixFatura.some((p) => p.status === 'enviado' || p.status === 'preparado')} onClick={() => setPagarAsaas(true)}
            title="Um Pix só, com o total em aberto, para quem recebe a fatura"><Icon name="raio" /> Pagar pelo Asaas</button>
        )}
        <button className="btn btn-primary" disabled={!abertas.length} onClick={() => setPagar(true)} title="Dar baixa nas compras (já pagou por fora)"><Icon name="check" /> Dar baixa na fatura</button>
      </div>

      {fatura && (
        <div className="cartoes-extrato">
          <div className="cartao-extrato" style={{ cursor: 'default' }}>
            <span className="kpi-label">Situação</span>
            <span><span className={'badge ' + SITUACAO[fatura.situacao].classe}>{SITUACAO[fatura.situacao].label}</span>{fatura.pago_em && fatura.situacao === 'paga' && <span className="muted small"> em {dataBR(fatura.pago_em)}</span>}</span>
          </div>
          <div className="cartao-extrato" style={{ cursor: 'default' }}>
            <span className="kpi-label">Fecha em</span>
            <span className="cartao-valor num">{dataBR(fatura.fechamento)}</span>
          </div>
          <div className="cartao-extrato" style={{ cursor: 'default' }}>
            <span className="kpi-label">Vence em</span>
            <span className="cartao-valor num">{dataBR(fatura.vencimento)}</span>
          </div>
          <div className="cartao-extrato" style={{ cursor: 'default' }}>
            <span className="kpi-label">Valor da fatura (R$)</span>
            <span className="cartao-valor num saida">{brl(fatura.situacao === 'paga' ? fatura.total : fatura.total - (fatura.antecipado ?? 0))}</span>
            {fatura.situacao !== 'paga' && (fatura.antecipado ?? 0) > 0 && (
              <span className="muted small">compras <span className="num">{brl(fatura.total)}</span> · antecipado <span className="num">{brl(fatura.antecipado)}</span></span>
            )}
          </div>
          <div className="cartao-extrato total" style={{ cursor: 'default' }}>
            <span className="kpi-label">Falta pagar (R$)</span>
            <span className="cartao-valor num">{brl(fatura.em_aberto)}</span>
          </div>
        </div>
      )}

      <div className="table-wrap">
        <table>
          <thead>
            <tr><th>Compra</th><th>Descrição</th><th>Categoria</th><th>Situação</th><th className="r">Valor (R$)</th></tr>
          </thead>
          <tbody>
            {linhas.map(({ principal: l, aberta, valor }) => (
              <tr key={l.id}>
                <td className="num">{l.data_compra ? dataBR(l.data_compra) : <span className="muted">—</span>}</td>
                <td>
                  <div className="desc-principal">
                    <button type="button" className="desc-link" onClick={() => setEditar(aberta ?? l)} title="Abrir para editar">{l.descricao}</button>
                    {l.total_parcelas && <span className="muted small"> · {l.parcela}/{l.total_parcelas}</span>}
                  </div>
                  <div className="desc-sub">{[l.contato, l.centro_custo].filter(Boolean).join(' · ')}</div>
                </td>
                <td>{l.categoria_nome ?? <span className="muted">Sem categoria</span>}</td>
                <td><StatusBadge status={(aberta ?? l).status} /></td>
                <td className="r num saida">{brl(valor)}</td>
              </tr>
            ))}
            {pagamentos.map((p) => {
              const antecipado = !!fatura && p.data <= fatura.fechamento;
              return (
                <tr key={`pg-${p.data}-${p.conta}`} className="linha-pagamento">
                  <td className="num">{dataBR(p.data)}</td>
                  <td>
                    <div className="desc-principal">
                      <button type="button" className="desc-link" onClick={() => setCorrigir(p)} title="Trocar a conta ou a data do pagamento">{antecipado ? 'Pagamento antecipado' : 'Pagamento da fatura'}</button>
                    </div>
                    <div className="desc-sub">{p.conta ? `pago pela ${p.conta}` : ''}</div>
                  </td>
                  <td><span className="muted">—</span></td>
                  <td><StatusBadge status="pago" /></td>
                  <td className="r num entrada">−{brl(p.valor)}</td>
                </tr>
              );
            })}
          </tbody>
          {compras.length > 0 && (
            <tfoot>
              <tr><td colSpan={4}>{linhas.length} compra(s)</td><td className="r num">{brl(linhas.reduce((s, x) => s + x.valor, 0))}</td></tr>
              {pagamentos.length > 0 && (
                <tr><td colSpan={4}>Falta pagar</td><td className="r num">{brl(fatura?.em_aberto ?? abertas.reduce((s, l) => s + l.valor, 0))}</td></tr>
              )}
            </tfoot>
          )}
        </table>
        {det.data && !compras.length && <div className="vazio">Nenhuma compra nesta fatura ainda.</div>}
        {(q.erro || det.erro) && <div className="vazio alerta">{q.erro ?? det.erro}</div>}
      </div>
      {pixFatura.length > 0 && <div style={{ padding: '0 16px 12px' }}><PainelPagamentosAsaas pagamentos={pixFatura} onMudou={() => { asaas.recarregar(); recarregar(); }} /></div>}
      <p className="muted small" style={{ margin: '8px 16px 12px' }}>
        <b>Pagar pelo Asaas</b> prepara um Pix só, com o total em aberto, para {cartao.fornecedor ?? 'quem recebe a fatura (cadastre no cartão)'};
        depois do seu OK ele sobe agendado para o vencimento. Quando sair, concilie o movimento do Asaas com as compras da fatura
        (Conciliação → vários lançamentos). <b>Dar baixa na fatura</b> serve para quando já foi pago por fora.
        Cada compra continua com a própria categoria nos relatórios.
      </p>

      {corrigir && venc && <CorrigirPagamento cartaoId={cartao.id} vencimento={venc} pagamento={corrigir} onClose={() => setCorrigir(null)} onSalvo={() => { setCorrigir(null); recarregar(); }} />}
      {nova && <LancamentoForm tipo="pagar" cartaoInicial={cartao.id} onClose={() => setNova(false)} onSaved={concluir} />}
      {editar && <LancamentoForm tipo="pagar" lancamento={editar} onClose={() => setEditar(null)} onSaved={concluir} />}
      {pagarAsaas && (
        <PixFaturaModal cartao={cartao} vencimento={venc!} total={abertas.reduce((s, l) => s + l.valor, 0)} compras={abertas.length}
          contas={asaas.contasPagamento} onClose={() => setPagarAsaas(false)} onSalvo={() => { setPagarAsaas(false); asaas.recarregar(); }} />
      )}
      {pagar && (
        <BaixaModal
          lancamentos={abertas}
          parcialLote
          contaPadrao={cartao.conta_bancaria_id}
          titulo={`Pagar fatura ${nomeCartao(cartao)} · vence ${dataBR(venc!)} · ${brl(abertas.reduce((s, l) => s + l.valor, 0))}`}
          onClose={() => setPagar(false)}
          onSaved={concluir}
        />
      )}
    </div>
  );
}

/** Prepara o Pix da fatura inteira pelo Asaas (nada sai ainda: o envio pede o OK do dono). */
function PixFaturaModal({ cartao, vencimento, total, compras, contas, onClose, onSalvo }: {
  cartao: Cartao; vencimento: string; total: number; compras: number; contas: { id: number; nome: string }[]; onClose: () => void; onSalvo: () => void;
}) {
  const { base } = useEmpresa();
  const acao = useAcao();
  const [conta, setConta] = useState(contas[0]?.id ?? 0);
  const preparar = async () => {
    if (await acao(() => api.post(`${base}/asaas/pagamentos`, { cartao_id: cartao.id, vencimento, conta_bancaria_id: conta }), 'Pix da fatura preparado. Confira e dê o OK logo abaixo.')) onSalvo();
  };
  return (
    <Modal titulo="Pagar fatura pelo Asaas" onClose={onClose}
      rodape={<><button className="btn" onClick={onClose}>Cancelar</button><button className="btn btn-primary" onClick={preparar} disabled={!cartao.fornecedor}>Preparar Pix</button></>}>
      <p style={{ marginTop: 0 }}>
        <b>{nomeCartao(cartao)}</b> · fatura que vence em {dataBR(vencimento)}<br />
        {compras} compra(s) em aberto · <b className="num">{brl(total)}</b><br />
        Pix para: <b>{cartao.fornecedor ?? '—'}</b>
      </p>
      {!cartao.fornecedor && <div className="erro-box">Informe em "Editar cartão" quem recebe o pagamento da fatura (e cadastre a chave Pix dessa pessoa em Clientes e fornecedores).</div>}
      <Field label="Pagar pela conta">
        <select className="select input" value={conta} onChange={(e) => setConta(Number(e.target.value))}>
          {contas.map((c) => <option key={c.id} value={c.id}>{c.nome}</option>)}
        </select>
      </Field>
      <p className="muted small">
        Preparar não envia nada. O valor é o total em aberto na hora do envio: se você lançar mais compras nesta fatura antes do OK, ele acompanha.
        Depois do OK o Pix sobe ao Asaas agendado para o vencimento e só sai quando for aprovado com o token lá.
      </p>
    </Modal>
  );
}

function CartaoForm({ cartao, onClose, onSalvo }: { cartao: Cartao | null; onClose: () => void; onSalvo: (id: number | null) => void }) {
  const { base, contas } = useEmpresa();
  const acao = useAcao();
  const fornecedores = useApi<Contato[]>(`${base}/contatos?tipo=fornecedor`);
  const [f, setF] = useState({
    nome: cartao?.nome ?? '',
    final: cartao?.final ?? '',
    dia_fechamento: cartao?.dia_fechamento ?? 27,
    dia_vencimento: cartao?.dia_vencimento ?? 4,
    conta_bancaria_id: (cartao?.conta_bancaria_id ?? contas.find((c) => c.ativa)?.id ?? '') as number | '',
    fornecedor: cartao?.fornecedor ?? '',
    ativo: cartao?.ativo ?? true,
    limite: cartao?.limite ?? 0,
  });
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((x) => ({ ...x, [k]: v }));
  const salvar = async () => {
    let r: Cartao | null = null;
    const ok = await acao(async () => {
      r = cartao ? await api.put<Cartao>(`${base}/cartoes/${cartao.id}`, f) : await api.post<Cartao>(`${base}/cartoes`, f);
    }, cartao ? 'Cartão atualizado.' : 'Cartão cadastrado.');
    if (ok) onSalvo((r as Cartao | null)?.id ?? null);
  };
  const excluir = async () => {
    if (!cartao || !confirm(`Excluir o cartão ${nomeCartao(cartao)}?`)) return;
    if (await acao(() => api.del(`${base}/cartoes/${cartao.id}`), 'Cartão excluído.')) onSalvo(null);
  };
  const dia = (k: 'dia_fechamento' | 'dia_vencimento') => (
    <input className="input" type="number" min={1} max={31} value={f[k]} onChange={(e) => set(k, Math.max(1, Math.min(31, Number(e.target.value) || 1)))} />
  );
  return (
    <Modal titulo={cartao ? `Editar ${nomeCartao(cartao)}` : 'Novo cartão de crédito'} onClose={onClose}
      rodape={<>
        {cartao && <button className="btn btn-danger" style={{ marginRight: 'auto' }} onClick={excluir}><Icon name="lixo" /> Excluir</button>}
        <button className="btn" onClick={onClose}>Cancelar</button>
        <button className="btn btn-primary" onClick={salvar}>Salvar</button>
      </>}>
      <div className="form-grid">
        <Field label="Nome do cartão"><input className="input" autoFocus value={f.nome} onChange={(e) => set('nome', e.target.value)} placeholder="Ex.: Nubank PJ" /></Field>
        <Field label="Final (4 últimos números)"><input className="input" inputMode="numeric" maxLength={4} value={f.final} onChange={(e) => set('final', e.target.value.replace(/\D/g, ''))} placeholder="Opcional" /></Field>
        <Field label="Limite do cartão (opcional)"><MoneyInput value={f.limite} onChange={(v) => set('limite', v)} /></Field>
        <Field label="Dia em que a fatura fecha">{dia('dia_fechamento')}</Field>
        <Field label="Dia em que a fatura vence">{dia('dia_vencimento')}</Field>
        <Field label="Conta que paga a fatura">
          <select className="select input" value={f.conta_bancaria_id} onChange={(e) => set('conta_bancaria_id', e.target.value === '' ? '' : Number(e.target.value))}>
            <option value="">Selecione…</option>
            {contas.filter((c) => c.ativa || c.id === f.conta_bancaria_id).map((c) => <option key={c.id} value={c.id}>{c.nome}</option>)}
          </select>
        </Field>
        <Field label="Quem recebe o pagamento da fatura">
          <input className="input" list="fornecedores-cartao" value={f.fornecedor} onChange={(e) => set('fornecedor', e.target.value)} placeholder="Ex.: dono do cartão (fornecedor)" />
          <datalist id="fornecedores-cartao">{fornecedores.data?.map((c) => <option key={c.id} value={c.nome} />)}</datalist>
        </Field>
        {cartao && (
          <label className="check full"><input type="checkbox" checked={f.ativo} onChange={(e) => set('ativo', e.target.checked)} /> Cartão ativo (desativado some da escolha em novas despesas)</label>
        )}
        <div className="full muted small">
          Compra até o dia do fechamento entra na fatura daquele mês; depois dele, na do mês seguinte. Ex.: fecha dia {f.dia_fechamento} e vence dia {f.dia_vencimento}.
          Mudar esses dias vale para as próximas compras; as já lançadas mantêm o vencimento.
        </div>
      </div>
    </Modal>
  );
}

/** Corrige um pagamento da fatura: troca a conta que pagou e, se preciso, a data. */
function CorrigirPagamento({ cartaoId, vencimento, pagamento: p, onClose, onSalvo }: {
  cartaoId: number; vencimento: string; pagamento: { data: string; contaId: number | null; conta: string | null; valor: number; travado: boolean }; onClose: () => void; onSalvo: () => void;
}) {
  const { base, contas } = useEmpresa();
  const acao = useAcao();
  const [conta, setConta] = useState<number | ''>(p.contaId ?? '');
  const [data, setData] = useState(p.data);
  const mudou = conta !== (p.contaId ?? '') || data !== p.data;
  const salvar = async () => {
    if (await acao(() => api.post(`${base}/cartoes/${cartaoId}/fatura/pagamento`, { vencimento, data_pagamento: p.data, conta_atual: p.contaId, conta_bancaria_id: conta || null, nova_data: data }), 'Pagamento corrigido.')) onSalvo();
  };
  return (
    <Modal titulo="Pagamento da fatura" onClose={onClose} largura={460}
      rodape={<>
        <button className="btn" onClick={onClose}>{p.travado ? 'Fechar' : 'Cancelar'}</button>
        {!p.travado && <button className="btn btn-primary" disabled={!mudou || !conta} onClick={salvar}>Salvar</button>}
      </>}>
      <p style={{ marginTop: 0 }}><b className="num">{brl(p.valor)}</b> pagos em {dataBR(p.data)}{p.conta ? ` pela ${p.conta}` : ''}.</p>
      {p.travado ? (
        <p className="muted">Este pagamento foi conciliado com o extrato do banco (ou saiu pelo Asaas), então a conta é a do extrato.
          Para trocar, desfaça a conciliação em Conciliação e concilie de novo na conta certa.</p>
      ) : (
        <>
          <Field label="Conta que pagou">
            <select className="select input" value={conta} onChange={(e) => setConta(e.target.value === '' ? '' : Number(e.target.value))}>
              <option value="">Escolha a conta</option>
              {contas.filter((c) => c.ativa || c.id === p.contaId).map((c) => <option key={c.id} value={c.id}>{c.nome}</option>)}
            </select>
          </Field>
          <Field label="Data do pagamento">
            <input type="date" className="input" value={data} max={new Date().toISOString().slice(0, 10)} onChange={(e) => setData(e.target.value)} />
          </Field>
          <p className="muted small">Vale para todas as compras desta fatura pagas nesse dia por essa conta. O saldo das contas se ajusta sozinho.</p>
        </>
      )}
    </Modal>
  );
}
