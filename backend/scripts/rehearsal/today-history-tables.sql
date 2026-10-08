-- TEST-ONLY (Explorer Plan A rehearsal): today's production shape of the four
-- explorer history tables, verbatim from `pg_dump -s` on the box
-- (PostgreSQL 16.15, read-only capture of 2026-10-06 22:54Z): plain tables,
-- their pglz pins, their per-table autovacuum settings and all fifteen
-- indexes. rehearse-explorer-partitions.mjs applies this to an empty
-- *_rehearsal database BEFORE the real boot DDL (schema-explorer.sql,
-- schema-alerts.sql, schema-dex.sql), whose CREATE TABLE IF NOT EXISTS for
-- these four names are then no-ops, exactly as on production.

CREATE TABLE public.logs (
    tx_hash text NOT NULL,
    log_index integer NOT NULL,
    block_number bigint NOT NULL,
    ts bigint NOT NULL,
    address text NOT NULL,
    topic0 text,
    topic1 text,
    topic2 text,
    topic3 text,
    data text DEFAULT '0x'::text NOT NULL,
    event_name text,
    decoded text,
    decoder text
)
WITH (autovacuum_vacuum_scale_factor='0.02', autovacuum_analyze_scale_factor='0.02', autovacuum_vacuum_cost_delay='10');
ALTER TABLE ONLY public.logs ALTER COLUMN data SET COMPRESSION pglz;
ALTER TABLE ONLY public.logs ALTER COLUMN decoded SET COMPRESSION pglz;
ALTER TABLE public.logs OWNER TO nest;
CREATE TABLE public.native_transfers (
    tx_hash text NOT NULL,
    block_number bigint NOT NULL,
    ts bigint NOT NULL,
    from_addr text NOT NULL,
    to_addr text NOT NULL,
    value text DEFAULT '0'::text NOT NULL,
    is_internal smallint DEFAULT 0 NOT NULL
);
ALTER TABLE public.native_transfers OWNER TO nest;
CREATE TABLE public.token_transfers (
    chain_id integer DEFAULT 0 NOT NULL,
    tx_hash text NOT NULL,
    log_index integer NOT NULL,
    block_number bigint NOT NULL,
    ts bigint NOT NULL,
    token text NOT NULL,
    from_addr text NOT NULL,
    to_addr text NOT NULL,
    amount text DEFAULT '0'::text NOT NULL,
    decimals integer,
    symbol text,
    name text,
    is_mint smallint DEFAULT 0 NOT NULL,
    is_burn smallint DEFAULT 0 NOT NULL
)
WITH (autovacuum_vacuum_scale_factor='0.02', autovacuum_analyze_scale_factor='0.02', autovacuum_vacuum_cost_delay='10');
ALTER TABLE public.token_transfers OWNER TO nest;
CREATE TABLE public.transactions (
    hash text NOT NULL,
    block_number bigint NOT NULL,
    block_hash text,
    ts bigint NOT NULL,
    tx_index integer DEFAULT 0 NOT NULL,
    from_addr text NOT NULL,
    to_addr text,
    created_contract text,
    nonce bigint,
    value text DEFAULT '0'::text NOT NULL,
    gas text,
    gas_price text,
    max_fee text,
    max_priority_fee text,
    tx_type integer,
    input text DEFAULT '0x'::text NOT NULL,
    method_selector text,
    method_name text,
    status integer,
    gas_used text,
    effective_gas_price text,
    fee text,
    log_count bigint DEFAULT 0 NOT NULL,
    token_transfer_count bigint DEFAULT 0 NOT NULL,
    category text,
    error text
)
WITH (autovacuum_vacuum_scale_factor='0.02', autovacuum_analyze_scale_factor='0.02', autovacuum_vacuum_cost_delay='10');
ALTER TABLE ONLY public.transactions ALTER COLUMN input SET COMPRESSION pglz;
ALTER TABLE public.transactions OWNER TO nest;
ALTER TABLE ONLY public.logs
    ADD CONSTRAINT logs_pkey PRIMARY KEY (tx_hash, log_index);
ALTER TABLE ONLY public.native_transfers
    ADD CONSTRAINT native_transfers_pkey PRIMARY KEY (tx_hash);
ALTER TABLE ONLY public.token_transfers
    ADD CONSTRAINT token_transfers_pkey PRIMARY KEY (tx_hash, log_index);
ALTER TABLE ONLY public.transactions
    ADD CONSTRAINT transactions_pkey PRIMARY KEY (hash);
CREATE INDEX idx_logs_topic0_block ON public.logs USING btree (topic0, block_number DESC);
CREATE INDEX idx_logs_ts ON public.logs USING btree (ts DESC);
CREATE INDEX idx_nt_block ON public.native_transfers USING btree (block_number);
CREATE INDEX idx_nt_from_block ON public.native_transfers USING btree (from_addr, block_number DESC);
CREATE INDEX idx_nt_to_block ON public.native_transfers USING btree (to_addr, block_number DESC);
CREATE INDEX idx_nt_ts ON public.native_transfers USING btree (ts DESC);
CREATE INDEX idx_tt_block ON public.token_transfers USING btree (block_number);
CREATE INDEX idx_tt_ts ON public.token_transfers USING btree (ts DESC);
CREATE INDEX idx_tx_block ON public.transactions USING btree (block_number DESC, tx_index DESC);
CREATE INDEX idx_tx_ts ON public.transactions USING btree (ts DESC);
CREATE INDEX idx_tx_unenriched ON public.transactions USING btree (block_number DESC) WHERE (gas_used IS NULL);
