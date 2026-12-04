import { useState } from 'react';
import { api } from '../lib/api';
import { useEmpresa } from '../lib/empresa';
import { brl } from '../lib/format';
import type { TipoLancamento } from '../types';
import { Field, Modal, useAcao } from './ui';

/** O que uma ação em lote deixou de fora, com o motivo. */
export interface Ignorado { id: number; descricao: string; motivo: string }

/** O mínimo que as telas (Contas a pagar/receber e Extrato) passam de cada lançamento marcado. */
export interface ItemLote { id: number; tipo: TipoLancamento; data_pagamento: string | null; extrato_id: number | null; transferencia_id?: string | null; valor: number }

type CampoLote = 'data_pagamento' | 'vencimento' | 'categoria_id' | 'centro_custo' | 'conta_bancaria_id' | 'contato';

/** Editar vários lançamentos de uma vez: marca o que quer mudar e só isso muda em todos os selecionados. */
export function EditarLoteModal({ selecao, contatos, onClose, onDone }: { selecao: ItemLote[]; contatos: string[]; onClose: () => void; onDone: (titulo: string, ignorados: Ignorado[]) => void }) {
  const { base, categorias, contas } = useEmpresa();
  const acao = useAcao();
  const [marcados, setMarcados] = useState<Set<CampoLote>>(new Set());
  const [v, setV] = useState({ data_pagamento: '', vencimento: '', categoria_id: '', centro_custo: '', conta_bancaria_id: '', contato: '' });
  const pagos = selecao.filter((l) => l.data_pagamento).length;
  const abertos = selecao.length - pagos;
  const conciliados = selecao.filter((l) => l.extrato_id).length;
  const transferencias = selecao.filter((l) => l.transferencia_id).length;
  // Se a seleção mistura receitas e despesas, a categoria só vale para as do mesmo tipo (o resto aparece na lista "ficaram de fora").
  const tipos = new Set(selecao.filter((l) => !l.transferencia_id).map((l) => l.tipo));
  const misturado = tipos.size > 1;
  const tipoUnico = tipos.size === 1 ? [...tipos][0] : null;
  const nomeContato = tipoUnico === 'receber' ? 'Cliente' : tipoUnico === 'pagar' ? 'Fornecedor' : 'Cliente / fornecedor';
  const alternar = (k: CampoLote) => setMarcados((m) => { const n = new Set(m); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  const linha = (k: CampoLote, rotulo: string, campo: React.ReactNode, ajuda?: string) => (
    <div className="form-grid" style={{ alignItems: 'end', marginBottom: 8 }}>
      <label className="check" style={{ alignSelf: 'center' }}><input type="checkbox" checked={marcados.has(k)} onChange={() => alternar(k)} /> {rotulo}</label>
      <Field label={ajuda ?? ' '}>{campo}</Field>
    </div>
  );
  const salvar = async () => {
    if (!marcados.size) return onClose();
    const campos: Record<string, string | number | null> = {};
    for (const k of marcados) {
      const valor = v[k];
      if ((k === 'data_pagamento' || k === 'vencimento' || k === 'conta_bancaria_id') && !valor) return void (await acao(() => Promise.reject(new Error('Preencha os campos marcados.'))));
      campos[k] = k === 'categoria_id' || k === 'conta_bancaria_id' ? (valor ? Number(valor) : null) : valor || null;
    }
    let r: { alterados: number; ignorados: Ignorado[] } | null = null;
    const ok = await acao(async () => { r = await api.post(`${base}/lancamentos/editar-lote`, { ids: selecao.map((l) => l.id), campos }); });
    if (ok && r) {
      const res = r as { alterados: number; ignorados: Ignorado[] };
      onDone(`${res.alterados} alterado(s); estes não mudaram em tudo`, res.ignorados);
    }
  };
  const opcoesCategoria = (tipo: 'receita' | 'despesa') => categorias.filter((c) => c.tipo === tipo).map((c) => <option key={c.id} value={c.id}>{c.nome}</option>);
  return (
    <Modal titulo={`Editar ${selecao.length} lançamento(s)`} onClose={onClose} largura={640}
      rodape={<><button className="btn" onClick={onClose}>Cancelar</button><button className="btn btn-primary" onClick={salvar} disabled={!marcados.size}>Aplicar em {selecao.length}</button></>}>
      <p className="muted small" style={{ marginTop: 0 }}>
        Marque só o que quer mudar; o resto fica como está. Selecionados: {pagos} pago(s), {abertos} em aberto{conciliados ? `, ${conciliados} conciliado(s) com o extrato` : ''}{transferencias ? `, ${transferencias} de transferência` : ''}.
      </p>
      {linha('vencimento', 'Vencimento', <input className="input" type="date" value={v.vencimento} onChange={(e) => setV({ ...v, vencimento: e.target.value })} />, 'Só nos em aberto')}
      {linha('data_pagamento', 'Data de pagamento', <input className="input" type="date" value={v.data_pagamento} onChange={(e) => setV({ ...v, data_pagamento: e.target.value })} />,
        'Só nos já pagos e não conciliados')}
      {linha('categoria_id', 'Categoria', (
        <select className="select input" value={v.categoria_id} onChange={(e) => setV({ ...v, categoria_id: e.target.value })}>
          <option value="">Sem categoria</option>
          {tipoUnico === 'receber' && opcoesCategoria('receita')}
          {tipoUnico === 'pagar' && opcoesCategoria('despesa')}
          {misturado && <><optgroup label="Receitas">{opcoesCategoria('receita')}</optgroup><optgroup label="Despesas">{opcoesCategoria('despesa')}</optgroup></>}
        </select>
      ), misturado ? 'Só muda nos do mesmo tipo (receita ou despesa)' : undefined)}
      {linha('centro_custo', 'Centro de custo', <input className="input" value={v.centro_custo} onChange={(e) => setV({ ...v, centro_custo: e.target.value })} placeholder="Vazio = sem centro de custo" />)}
      {linha('conta_bancaria_id', 'Conta bancária', (
        <select className="select input" value={v.conta_bancaria_id} onChange={(e) => setV({ ...v, conta_bancaria_id: e.target.value })}>
          <option value="">Selecione…</option>
          {contas.filter((c) => c.ativa).map((c) => <option key={c.id} value={c.id}>{c.nome}</option>)}
        </select>
      ), 'Não muda nos conciliados')}
      {linha('contato', nomeContato, (
        <>
          <input className="input" list="contatos-lote" value={v.contato} onChange={(e) => setV({ ...v, contato: e.target.value })} placeholder="Escolha ou digite um novo" />
          <datalist id="contatos-lote">{contatos.map((c) => <option key={c} value={c} />)}</datalist>
        </>
      ))}
      <p className="muted small">Transferências ficam de fora. Ao final, aparece a lista do que não pôde mudar e o porquê.</p>
    </Modal>
  );
}

/** Confirma e exclui vários de uma vez; conciliados e transferências ficam de fora (o servidor avisa o porquê). */
export async function excluirLote(base: string, selecao: ItemLote[], acao: ReturnType<typeof useAcao>): Promise<{ excluidos: number; ignorados: Ignorado[] } | null> {
  const pagos = selecao.filter((l) => l.data_pagamento).length;
  const total = selecao.reduce((s, l) => s + l.valor, 0);
  const aviso = pagos ? `\n\n${pagos} deles já estão pagos: o saldo das contas muda.` : '';
  if (!confirm(`Excluir ${selecao.length} lançamento(s), somando ${brl(total)}? Isso não pode ser desfeito.${aviso}\n\nOs conciliados com o extrato e as transferências ficam de fora.`)) return null;
  let r: { excluidos: number; ignorados: Ignorado[] } | null = null;
  const ok = await acao(async () => { r = await api.post(`${base}/lancamentos/excluir-lote`, { ids: selecao.map((l) => l.id) }); });
  return ok ? r : null;
}

/** Lista do que ficou de fora numa ação em lote. */
export function ForaDoLoteModal({ titulo, itens, onClose }: { titulo: string; itens: Ignorado[]; onClose: () => void }) {
  return (
    <Modal titulo={titulo} onClose={onClose} rodape={<button className="btn btn-primary" onClick={onClose}>Entendi</button>}>
      <div className="lista">
        {itens.map((i, n) => (
          <div key={`${i.id}-${n}`} className="sugestao"><div style={{ minWidth: 0 }}><div className="desc-principal">{i.descricao}</div><div className="desc-sub">{i.motivo}</div></div></div>
        ))}
      </div>
    </Modal>
  );
}
