-- Esquema do FinVision para Postgres (Supabase).
-- Rode com `npm run db:setup` ou cole no SQL Editor do Supabase. Pode ser executado de novo sem perder dados.
-- Valores monetários em centavos (bigint); datas sem hora em `date`.

create table if not exists empresas (
  id bigint generated always as identity primary key,
  nome text not null,
  documento text,
  criado_em timestamptz not null default now()
);

-- Quem pode acessar cada empresa. user_id é o id do usuário no Supabase Auth.
create table if not exists membros (
  empresa_id bigint not null references empresas(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  papel text not null default 'dono' check (papel in ('dono', 'membro')),
  criado_em timestamptz not null default now(),
  primary key (empresa_id, user_id)
);
create index if not exists ix_membros_user on membros (user_id);

create table if not exists contas_bancarias (
  id bigint generated always as identity primary key,
  empresa_id bigint not null references empresas(id) on delete cascade,
  nome text not null,
  banco text,
  saldo_inicial bigint not null default 0,
  data_saldo_inicial date not null,
  ativa integer not null default 1
);
create index if not exists ix_contas_empresa on contas_bancarias (empresa_id);

create table if not exists categorias (
  id bigint generated always as identity primary key,
  empresa_id bigint not null references empresas(id) on delete cascade,
  nome text not null,
  tipo text not null check (tipo in ('receita', 'despesa'))
);
create index if not exists ix_categorias_empresa on categorias (empresa_id);

create table if not exists lancamentos (
  id bigint generated always as identity primary key,
  empresa_id bigint not null references empresas(id) on delete cascade,
  tipo text not null check (tipo in ('pagar', 'receber')),
  descricao text not null,
  contato text,
  categoria_id bigint references categorias(id) on delete set null,
  conta_bancaria_id bigint references contas_bancarias(id) on delete set null,
  valor bigint not null check (valor > 0),
  vencimento date not null,
  documento text,
  observacao text,
  data_pagamento date,
  valor_pago bigint,
  origem_baixa text check (origem_baixa in ('manual', 'conciliacao')),
  grupo_parcelas uuid,
  parcela integer,
  total_parcelas integer,
  criado_em timestamptz not null default now()
);
create index if not exists ix_lanc_empresa_venc on lancamentos (empresa_id, vencimento);
create index if not exists ix_lanc_empresa_pag on lancamentos (empresa_id, data_pagamento);
create index if not exists ix_lanc_conta on lancamentos (conta_bancaria_id);

create table if not exists extrato_itens (
  id bigint generated always as identity primary key,
  empresa_id bigint not null references empresas(id) on delete cascade,
  conta_bancaria_id bigint not null references contas_bancarias(id) on delete cascade,
  data date not null,
  descricao text,
  valor bigint not null,
  fitid text not null,
  lancamento_id bigint unique references lancamentos(id) on delete set null,
  ignorado integer not null default 0,
  importado_em timestamptz not null default now(),
  unique (conta_bancaria_id, fitid)
);
create index if not exists ix_extrato_conta_data on extrato_itens (conta_bancaria_id, data);

-- Convites para entrar numa empresa. O link carrega o token; só aceita quem estiver logado com o e-mail convidado.
create table if not exists convites (
  id bigint generated always as identity primary key,
  empresa_id bigint not null references empresas(id) on delete cascade,
  email text not null,
  papel text not null default 'membro' check (papel in ('dono', 'membro')),
  token uuid not null unique default gen_random_uuid(),
  criado_por uuid references auth.users(id) on delete set null,
  criado_em timestamptz not null default now(),
  expira_em timestamptz not null default now() + interval '14 days',
  aceito_em timestamptz,
  aceito_por uuid references auth.users(id) on delete set null
);
create index if not exists ix_convites_empresa on convites (empresa_id);

-- Escritório (BPO): quem é membro dele acessa todas as empresas vinculadas, define o segmento de cada uma e convida os clientes.
create table if not exists escritorios (
  id bigint generated always as identity primary key,
  nome text not null,
  criado_em timestamptz not null default now()
);

create table if not exists escritorio_membros (
  escritorio_id bigint not null references escritorios(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  papel text not null default 'admin' check (papel in ('admin', 'colaborador')),
  criado_em timestamptz not null default now(),
  primary key (escritorio_id, user_id)
);
create index if not exists ix_escritorio_membros_user on escritorio_membros (user_id);

-- Segmento define o modelo de telas da empresa (serviço ou produto). Empresas antigas viram "serviço".
alter table empresas add column if not exists escritorio_id bigint references escritorios(id) on delete set null;
alter table empresas add column if not exists segmento text not null default 'servico';
do $$ begin
  alter table empresas add constraint empresas_segmento_check check (segmento in ('servico', 'produto'));
exception when duplicate_object then null; end $$;
create index if not exists ix_empresas_escritorio on empresas (escritorio_id);
-- Relatório semanal: quando ligado, a receita conta só nova venda (tipo_receita = 'nova'). Vale por empresa.
alter table empresas add column if not exists semanal_so_nova_venda boolean not null default false;
-- Relatório semanal: a análise de pagamentos agrupa por categoria (padrão) ou por centro de custo. Vale por empresa.
alter table empresas add column if not exists semanal_pagamentos_por text not null default 'categoria';
alter table empresas drop constraint if exists empresas_semanal_pagamentos_por_check;
alter table empresas add constraint empresas_semanal_pagamentos_por_check check (semanal_pagamentos_por in ('categoria', 'centro_custo'));
-- Relatório semanal: mostrar ou não o saldo em caixa (a Thunder não mostra). Vale por empresa.
alter table empresas add column if not exists semanal_mostrar_caixa boolean not null default true;

-- Linha da DRE onde cada categoria entra (receita bruta, deduções, custos, despesas operacionais, financeiras, outras).
-- "fora_resultado": transferências entre contas, empréstimos e aportes. Mexem no saldo, mas não entram na DRE nem no Forecast.
alter table categorias add column if not exists dre text;
alter table categorias drop constraint if exists categorias_dre_check;
alter table categorias add constraint categorias_dre_check check (dre in (
  'receita_bruta', 'deducao', 'custo', 'despesa_operacional', 'receita_financeira', 'despesa_financeira', 'outra_receita', 'outra_despesa', 'fora_resultado'));
-- Classifica categorias antigas pelo nome (só as que ainda não têm classificação).
update categorias set dre = case
    when tipo = 'receita' and nome ilike any (array['%financeir%', '%juros%', '%rendimento%']) then 'receita_financeira'
    when tipo = 'receita' and nome ilike 'outra%' then 'outra_receita'
    when tipo = 'receita' then 'receita_bruta'
    when nome ilike any (array['imposto%', '%simples%', '%das %', '%devolu%']) then 'deducao'
    when nome ilike any (array['%compra de mercad%', '%fornecedor%', '%frete%', '%embalag%', '%prestadores de servi%', '%mercadoria%', '%comiss%', '%materiais aplicados%']) then 'custo'
    when nome ilike any (array['%tarifa%', '%taxa%banc%', '%bancári%', '%juros%', '%financeir%', '%iof%']) then 'despesa_financeira'
    else 'despesa_operacional' end
  where dre is null;

-- Clientes e fornecedores. "chave" é o nome normalizado (minúsculas, sem acento, espaços simples):
-- é por ela que "Café Aroma" e "cafe  aroma" viram o mesmo cadastro.
create table if not exists contatos (
  id bigint generated always as identity primary key,
  empresa_id bigint not null references empresas(id) on delete cascade,
  nome text not null,
  chave text not null,
  tipo text not null default 'cliente' check (tipo in ('cliente', 'fornecedor', 'ambos')),
  documento text,
  email text,
  telefone text,
  observacao text,
  criado_em timestamptz not null default now(),
  unique (empresa_id, chave)
);
alter table lancamentos add column if not exists contato_id bigint references contatos(id) on delete set null;
create index if not exists ix_lanc_contato on lancamentos (contato_id);

-- Tipo de receita (só contas a receber): recorrente, nova venda (cliente entrando na base recorrente) ou avulsa.
alter table lancamentos add column if not exists tipo_receita text;
do $$ begin
  alter table lancamentos add constraint lancamentos_tipo_receita_check check (tipo_receita in ('recorrente', 'nova', 'avulsa'));
exception when duplicate_object then null; end $$;

-- Grupo da despesa no Forecast.
alter table categorias add column if not exists grupo_forecast text;
do $$ begin
  alter table categorias add constraint categorias_grupo_forecast_check check (grupo_forecast in ('investimento', 'imposto_anuncio', 'variavel', 'fixo'));
exception when duplicate_object then null; end $$;
update categorias set grupo_forecast = case
    when nome ilike any (array['%imposto%anúnc%', '%imposto%anunc%', '%imposto%ads%']) then 'imposto_anuncio'
    when nome ilike any (array['%anúnc%', '%anunc%', '%tráfego%', '%trafego%', '%ads%', '%mídia paga%', '%midia paga%']) then 'investimento'
    when dre in ('deducao', 'custo', 'despesa_financeira') or nome ilike any (array['%comiss%', '%taxa%']) then 'variavel'
    else 'fixo' end
  where grupo_forecast is null and tipo = 'despesa';

-- Liga os lançamentos antigos ao cadastro de contatos, criando os contatos a partir do texto digitado.
insert into contatos (empresa_id, nome, chave, tipo)
  select distinct on (empresa_id, k) empresa_id, trim(contato), k, case when tipo = 'receber' then 'cliente' else 'fornecedor' end
  from (select l.*, regexp_replace(translate(lower(trim(l.contato)), 'áàâãäéèêëíìîïóòôõöúùûüçñ', 'aaaaaeeeeiiiiooooouuuucn'), '\s+', ' ', 'g') as k
        from lancamentos l where l.contato_id is null and nullif(trim(l.contato), '') is not null) x
  order by empresa_id, k, criado_em
  on conflict (empresa_id, chave) do nothing;
update lancamentos l set contato_id = c.id from contatos c
  where l.contato_id is null and nullif(trim(l.contato), '') is not null and c.empresa_id = l.empresa_id
    and c.chave = regexp_replace(translate(lower(trim(l.contato)), 'áàâãäéèêëíìîïóòôõöúùûüçñ', 'aaaaaeeeeiiiiooooouuuucn'), '\s+', ' ', 'g');
update contatos c set tipo = 'ambos' where tipo <> 'ambos'
  and exists (select 1 from lancamentos l where l.contato_id = c.id and l.tipo = 'receber')
  and exists (select 1 from lancamentos l where l.contato_id = c.id and l.tipo = 'pagar');

-- Baixa com juros, multa e desconto; pagamento parcial gera um lançamento com o restante (restante_de aponta o original).
alter table lancamentos add column if not exists juros bigint not null default 0;
alter table lancamentos add column if not exists multa bigint not null default 0;
alter table lancamentos add column if not exists desconto bigint not null default 0;
alter table lancamentos add column if not exists restante_de bigint references lancamentos(id) on delete set null;

-- Transferência entre contas próprias: duas pernas (saída numa conta, entrada na outra) com o mesmo transferencia_id.
alter table lancamentos add column if not exists transferencia_id uuid;
create index if not exists ix_lanc_transferencia on lancamentos (transferencia_id) where transferencia_id is not null;

-- Centro de custo (texto livre), forma de pagamento e data prevista (quando se espera pagar/receber, se diferente do vencimento).
alter table lancamentos add column if not exists centro_custo text;
alter table lancamentos add column if not exists forma_pagamento text;
alter table lancamentos add column if not exists data_prevista date;

-- Logo da empresa (imagem pequena em data URL, já reduzida no navegador), usado no topo dos relatórios e no PDF.
alter table empresas add column if not exists logo text;

-- Valores do Forecast informados à mão por mês (ex.: clientes totais, quando o cliente paga adiantado).
create table if not exists forecast_ajustes (
  empresa_id bigint not null references empresas(id) on delete cascade,
  mes text not null check (mes ~ '^\d{4}-\d{2}$'),
  campo text not null check (campo in ('clientes')),
  valor bigint not null,
  primary key (empresa_id, mes, campo)
);

-- Conciliação com valor diferente do lançamento: o que é a diferença (multa, juros, desconto, pagamento parcial ou o valor total mudou).
alter table extrato_itens add column if not exists ajuste_motivo text;
alter table extrato_itens drop constraint if exists extrato_itens_ajuste_motivo_check;
alter table extrato_itens add constraint extrato_itens_ajuste_motivo_check check (ajuste_motivo in ('multa', 'juros', 'desconto', 'parcial', 'valor'));
alter table extrato_itens add column if not exists ajuste_valor bigint; -- banco − lançamento

-- Um movimento do banco conciliado com vários lançamentos (pagamento em conjunto): todos apontam para o item do extrato.
alter table lancamentos add column if not exists extrato_lote_id bigint references extrato_itens(id) on delete set null;
-- No lote, cada lançamento pode ter sido pago por valor diferente: o motivo e a diferença (pago − lançamento) ficam nele, para o Desfazer.
alter table lancamentos add column if not exists lote_ajuste_motivo text;
alter table lancamentos drop constraint if exists lancamentos_lote_ajuste_motivo_check;
alter table lancamentos add constraint lancamentos_lote_ajuste_motivo_check check (lote_ajuste_motivo in ('multa', 'juros', 'desconto', 'parcial', 'valor'));
alter table lancamentos add column if not exists lote_ajuste_valor bigint;

-- Colaboradores, para a provisão de folha (13º, férias, 1/3, FGTS). O valor da base sai da média do que foi pago à pessoa
-- (salário + comissões) pelo cadastro ligado; salario_base é usado quando ainda não há pagamentos.
create table if not exists colaboradores (
  id bigint generated always as identity primary key,
  empresa_id bigint not null references empresas(id) on delete cascade,
  nome text not null,
  vinculo text not null check (vinculo in ('clt', 'estagio', 'pj', 'socio')),
  contato_id bigint references contatos(id) on delete set null,
  salario_base bigint,
  admissao date,
  demissao date,
  ferias_desde date, -- início do período aquisitivo das férias a vencer (vazio = admissão)
  observacao text,
  criado_em timestamptz not null default now()
);

-- Bruto do holerite por mês de competência: quando informado, é a remuneração da provisão no lugar do líquido lançado.
create table if not exists colaborador_brutos (
  colaborador_id bigint not null references colaboradores(id) on delete cascade,
  mes text not null check (mes ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  valor bigint not null check (valor >= 0),
  atualizado_em timestamptz not null default now(),
  primary key (colaborador_id, mes)
);

-- CMV semanal (empresas de produto): o que a loja anota na aba de CMV da planilha (estoque inicial, compras e estoque
-- final de cada insumo por semana). CMV = estoque inicial + compras − estoque final. Uma semana por início, por empresa.
create table if not exists cmv_semanas (
  id bigint generated always as identity primary key,
  empresa_id bigint not null references empresas(id) on delete cascade,
  inicio date not null,
  fim date not null,
  meta_pct numeric(5, 2), -- meta de CMV em % do faturamento (definida no relatório; vazio = 40)
  importado_em timestamptz not null default now(),
  unique (empresa_id, inicio)
);
create table if not exists cmv_itens (
  id bigint generated always as identity primary key,
  semana_id bigint not null references cmv_semanas(id) on delete cascade,
  unidade text,
  item text not null,
  valor_unit bigint, -- centavos por unidade
  est_ini_qtd numeric,
  est_ini_valor bigint not null default 0,
  compras bigint not null default 0,
  est_fin_qtd numeric,
  est_fin_valor bigint not null default 0
);
create index if not exists cmv_itens_semana on cmv_itens (semana_id);
-- Faturamento bruto da semana pela aba de entradas da planilha (dia da venda); vazio = usa o do FinVision.
alter table cmv_semanas add column if not exists faturamento_planilha bigint;
alter table cmv_semanas add column if not exists dias_faturamento int;

-- Integração com o Asaas (só leitura): cobranças viram contas a receber (com baixa quando pagas) e as movimentações
-- da conta caem na conciliação. A chave de API de cada conta fica no Vault ('asaas_conta_<id>'), nunca nesta tabela.
create table if not exists asaas_contas (
  conta_bancaria_id bigint primary key references contas_bancarias(id) on delete cascade,
  empresa_id bigint not null references empresas(id) on delete cascade,
  categoria_receita_id bigint references categorias(id) on delete set null,
  categoria_tarifa_id bigint references categorias(id) on delete set null,
  desde date not null, -- busca movimentações e cobranças pagas a partir desta data
  ativo boolean not null default true,
  webhook_token uuid not null default gen_random_uuid(), -- o Asaas manda no cabeçalho asaas-access-token
  sincronizado_em timestamptz,
  ultimo_erro text
);
-- Cliente do Asaas → cadastro do FinVision (no Asaas costuma estar o nome da pessoa; aqui, o da empresa cliente).
create table if not exists asaas_clientes (
  empresa_id bigint not null references empresas(id) on delete cascade,
  cliente_asaas text not null,
  contato_id bigint not null references contatos(id) on delete cascade,
  primary key (empresa_id, cliente_asaas)
);
-- Pagamentos pelo Asaas (etapa 2): chave Pix do fornecedor e o pagamento preparado/enviado. Nada sobe ao Asaas sem o OK
-- no FinVision, e a transferência vai agendada, para esperar a aprovação com token no Asaas.
alter table contatos add column if not exists chave_pix text;
alter table contatos add column if not exists tipo_chave_pix text check (tipo_chave_pix in ('CPF', 'CNPJ', 'EMAIL', 'PHONE', 'EVP'));
alter table asaas_contas add column if not exists pagamentos boolean not null default false; -- liga só depois de confirmar o token no Asaas
create table if not exists asaas_pagamentos (
  lancamento_id bigint primary key references lancamentos(id) on delete cascade,
  empresa_id bigint not null references empresas(id) on delete cascade,
  conta_bancaria_id bigint not null references contas_bancarias(id) on delete cascade,
  status text not null check (status in ('preparado', 'enviado', 'pago', 'falhou', 'cancelado')),
  transfer_id text unique,
  valor bigint, -- o que foi enviado (o lançamento pode mudar depois)
  data_envio date, -- data agendada no Asaas
  chave_pix text,
  tipo_chave_pix text,
  status_asaas text,
  autorizado boolean, -- false enquanto espera o token no Asaas
  erro text,
  preparado_em timestamptz not null default now(),
  enviado_em timestamptz,
  enviado_por uuid
);
alter table lancamentos add column if not exists asaas_id text; -- id da cobrança no Asaas ('tarifa:<id>' para a taxa)
create unique index if not exists ux_lancamentos_asaas on lancamentos (empresa_id, asaas_id) where asaas_id is not null;
alter table lancamentos drop constraint if exists lancamentos_origem_baixa_check;
alter table lancamentos add constraint lancamentos_origem_baixa_check check (origem_baixa in ('manual', 'conciliacao', 'asaas'));

-- Segurança: o Supabase expõe o schema "public" pela API REST usando a chave pública (anon),
-- que fica visível no navegador. Com RLS ligado e nenhuma policy, essa via fica totalmente bloqueada.
-- Todo acesso passa pelo nosso servidor, que verifica o login e a empresa antes de cada consulta.
alter table empresas enable row level security;
alter table membros enable row level security;
alter table contas_bancarias enable row level security;
alter table categorias enable row level security;
alter table lancamentos enable row level security;
alter table extrato_itens enable row level security;
alter table convites enable row level security;
alter table escritorios enable row level security;
alter table escritorio_membros enable row level security;
alter table contatos enable row level security;
alter table forecast_ajustes enable row level security;
alter table asaas_contas enable row level security;
alter table asaas_clientes enable row level security;
alter table asaas_pagamentos enable row level security;
alter table colaboradores enable row level security;
alter table colaborador_brutos enable row level security;
alter table cmv_semanas enable row level security;
alter table cmv_itens enable row level security;

-- Cartão de crédito: cada compra é uma despesa (com categoria) que vence no dia da fatura.
-- Compra até o dia de fechamento entra na fatura que fecha naquele mês; depois dele, na do mês seguinte.
create table if not exists cartoes (
  id bigint generated always as identity primary key,
  empresa_id bigint not null references empresas(id) on delete cascade,
  nome text not null,
  final text,
  dia_fechamento integer not null check (dia_fechamento between 1 and 31),
  dia_vencimento integer not null check (dia_vencimento between 1 and 31),
  conta_bancaria_id bigint references contas_bancarias(id) on delete set null,
  fornecedor text,
  contato_id bigint references contatos(id) on delete set null,
  ativo boolean not null default true,
  criado_em timestamptz not null default now()
);
create index if not exists ix_cartoes_empresa on cartoes (empresa_id);
alter table cartoes add column if not exists limite bigint check (limite is null or limite >= 0); -- em centavos; opcional
alter table cartoes enable row level security;
alter table lancamentos add column if not exists cartao_id bigint references cartoes(id) on delete set null;
alter table lancamentos add column if not exists data_compra date;
create index if not exists ix_lanc_cartao on lancamentos (cartao_id, vencimento) where cartao_id is not null;
-- Fatura do cartão paga pelo Asaas: um Pix só, do total em aberto da fatura, para quem recebe a fatura (fornecedor do
-- cartão, ex.: o dono do cartão, que paga o banco). A linha fica presa a uma das compras (lancamento_id) só como chave.
alter table asaas_pagamentos add column if not exists cartao_id bigint references cartoes(id) on delete cascade;
alter table asaas_pagamentos add column if not exists fatura_vencimento date;

-- ===== Lembrete diário de contas a pagar por e-mail (igual ao do Pessoal) =====
-- Por empresa: ligado ou não e quantos dias de antecedência. Um envio por pessoa, por empresa, por dia.
alter table empresas add column if not exists lembrete_ativo boolean not null default true;
alter table empresas add column if not exists lembrete_dias integer not null default 3;
alter table empresas drop constraint if exists empresas_lembrete_dias_check;
alter table empresas add constraint empresas_lembrete_dias_check check (lembrete_dias between 1 and 15);
create table if not exists lembretes_enviados (
  empresa_id bigint not null references empresas(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  dia date not null,
  enviado_em timestamptz not null default now(),
  primary key (empresa_id, user_id, dia)
);
alter table lembretes_enviados enable row level security;
