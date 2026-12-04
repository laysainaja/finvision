import { useEffect, useMemo, useState } from 'react';
import { api, useApi } from '../lib/api';
import { useEmpresa } from '../lib/empresa';
import { brl, dataBR } from '../lib/format';
import { nomeCartao } from '../lib/cartao';
import type { Cartao, Contato, Fatura, Lancamento, SituacaoFatura } from '../types';
import { Field, Icon, Modal, StatusBadge, useAcao } from '../components/ui';
import { BaixaModal, LancamentoForm } from '../components/LancamentoForms';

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
                <span className="cartao-valor num saida">{brl(c.em_aberto ?? 0)}</span>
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
  const [nova, setNova] = useState(false);
  const [editar, setEditar] = useState<Lancamento | null>(null);
  const [pagar, setPagar] = useState(false);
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
        <button className="btn btn-primary" disabled={!abertas.length} onClick={() => setPagar(true)}><Icon name="check" /> Pagar fatura</button>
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
            <span className="kpi-label">Total da fatura (R$)</span>
            <span className="cartao-valor num saida">{brl(fatura.total)}</span>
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
            {compras.map((l) => (
              <tr key={l.id}>
                <td className="num">{l.data_compra ? dataBR(l.data_compra) : <span className="muted">—</span>}</td>
                <td>
                  <div className="desc-principal">
                    <button type="button" className="desc-link" onClick={() => setEditar(l)} title="Abrir para editar">{l.descricao}</button>
                    {l.total_parcelas && <span className="muted small"> · {l.parcela}/{l.total_parcelas}</span>}
                  </div>
                  <div className="desc-sub">{[l.contato, l.centro_custo].filter(Boolean).join(' · ')}</div>
                </td>
                <td>{l.categoria_nome ?? <span className="muted">Sem categoria</span>}</td>
                <td><StatusBadge status={l.status} /></td>
                <td className="r num saida">{brl(l.valor_pago ?? l.valor)}</td>
              </tr>
            ))}
          </tbody>
          {compras.length > 0 && (
            <tfoot><tr><td colSpan={4}>{compras.length} compra(s)</td><td className="r num">{brl(compras.reduce((s, l) => s + (l.valor_pago ?? l.valor), 0))}</td></tr></tfoot>
          )}
        </table>
        {det.data && !compras.length && <div className="vazio">Nenhuma compra nesta fatura ainda.</div>}
        {(q.erro || det.erro) && <div className="vazio alerta">{q.erro ?? det.erro}</div>}
      </div>
      <p className="muted small" style={{ margin: '8px 16px 12px' }}>
        Pagar a fatura dá baixa em todas as compras em aberto dela, na data e na conta que você escolher. Cada compra continua
        com a própria categoria nos relatórios. Se o banco cobrar juros ou multa, lance como uma despesa à parte.
      </p>

      {nova && <LancamentoForm tipo="pagar" cartaoInicial={cartao.id} onClose={() => setNova(false)} onSaved={concluir} />}
      {editar && <LancamentoForm tipo="pagar" lancamento={editar} onClose={() => setEditar(null)} onSaved={concluir} />}
      {pagar && (
        <BaixaModal
          lancamentos={abertas}
          contaPadrao={cartao.conta_bancaria_id}
          titulo={`Pagar fatura ${nomeCartao(cartao)} · vence ${dataBR(venc!)} · ${brl(abertas.reduce((s, l) => s + l.valor, 0))}`}
          onClose={() => setPagar(false)}
          onSaved={concluir}
        />
      )}
    </div>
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
        <Field label="Dia em que a fatura fecha">{dia('dia_fechamento')}</Field>
        <Field label="Dia em que a fatura vence">{dia('dia_vencimento')}</Field>
        <Field label="Conta que paga a fatura">
          <select className="select input" value={f.conta_bancaria_id} onChange={(e) => set('conta_bancaria_id', e.target.value === '' ? '' : Number(e.target.value))}>
            <option value="">Selecione…</option>
            {contas.filter((c) => c.ativa || c.id === f.conta_bancaria_id).map((c) => <option key={c.id} value={c.id}>{c.nome}</option>)}
          </select>
        </Field>
        <Field label="Fornecedor da fatura (banco do cartão)">
          <input className="input" list="fornecedores-cartao" value={f.fornecedor} onChange={(e) => set('fornecedor', e.target.value)} placeholder="Ex.: Nu Pagamentos" />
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
