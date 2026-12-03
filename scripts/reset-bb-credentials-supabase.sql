-- ==============================================================================
-- GLOBAL EXCHANGE / BANCO DO BRASIL - RESET ABSOLUTO E ISOLAMENTO DE CREDENCIAIS
-- Aplicação: 306878 | Contrato: 99069
-- ==============================================================================
-- Este script realiza uma varredura dinâmica completa em todo o banco do Supabase,
-- localizando qualquer tabela com colunas de credenciais BB (ex: configuracoes_api,
-- credentials, bb_config, etc.) e forçando o reset para vazio/NULL.
-- ==============================================================================

DO $$
DECLARE
    r RECORD;
    col_client_id TEXT;
    col_client_secret TEXT;
    col_gw_app_key TEXT;
    sql_stmt TEXT;
BEGIN
    RAISE NOTICE 'Iniciando varredura dinâmica de credenciais Banco do Brasil no Supabase...';

    -- 1. Varre dinamicamente todas as tabelas do schema public procurando colunas de credenciais BB
    FOR r IN (
        SELECT table_name 
        FROM information_schema.tables 
        WHERE table_schema = 'public' 
          AND table_type = 'BASE TABLE'
    ) LOOP
        -- Verifica se a tabela possui colunas relacionadas a credenciais do Banco do Brasil
        SELECT column_name INTO col_client_id 
        FROM information_schema.columns 
        WHERE table_schema = 'public' 
          AND table_name = r.table_name 
          AND column_name IN ('bb_client_id', 'client_id', 'bb_cliente_id')
        LIMIT 1;

        SELECT column_name INTO col_client_secret 
        FROM information_schema.columns 
        WHERE table_schema = 'public' 
          AND table_name = r.table_name 
          AND column_name IN ('bb_client_secret', 'client_secret', 'bb_cliente_secret')
        LIMIT 1;

        SELECT column_name INTO col_gw_app_key 
        FROM information_schema.columns 
        WHERE table_schema = 'public' 
          AND table_name = r.table_name 
          AND column_name IN ('bb_gw_app_key', 'gw_app_key', 'gw_dev_app_key', 'developer_app_key', 'api_key')
        LIMIT 1;

        -- Se a tabela tiver pelo menos uma dessas colunas, executa o reset condicional ou global
        IF col_client_id IS NOT NULL OR col_gw_app_key IS NOT NULL THEN
            -- Ignora a tabela de clientes para não apagar o ID do cliente titular (GX-CLI-0001)
            IF r.table_name NOT IN ('clients', 'movements', 'financial_transactions') THEN
                sql_stmt := 'UPDATE public.' || quote_ident(r.table_name) || ' SET ';
                
                IF col_client_id IS NOT NULL THEN
                    sql_stmt := sql_stmt || quote_ident(col_client_id) || ' = NULL, ';
                END IF;
                IF col_client_secret IS NOT NULL THEN
                    sql_stmt := sql_stmt || quote_ident(col_client_secret) || ' = NULL, ';
                END IF;
                IF col_gw_app_key IS NOT NULL THEN
                    sql_stmt := sql_stmt || quote_ident(col_gw_app_key) || ' = NULL, ';
                END IF;

                -- Remove a última vírgula
                sql_stmt := rtrim(sql_stmt, ', ');

                -- Se a tabela tiver coluna de contrato ou aplicação, filtra por 99069 / 306878
                IF EXISTS (
                    SELECT 1 FROM information_schema.columns 
                    WHERE table_schema = 'public' AND table_name = r.table_name AND column_name IN ('contrato', 'numero_contrato')
                ) THEN
                    sql_stmt := sql_stmt || ' WHERE (contrato IN (''99069'', ''306878'') OR numero_contrato IN (''99069'', ''306878''))';
                END IF;

                BEGIN
                    EXECUTE sql_stmt;
                    RAISE NOTICE 'Tabela % atualizada com reset de credenciais.', r.table_name;
                EXCEPTION WHEN OTHERS THEN
                    RAISE NOTICE 'Aviso ao atualizar %: %', r.table_name, SQLERRM;
                END;
            END IF;
        END IF;
    END LOOP;
END $$;

-- 2. Garante a criação / sanitização padrão da tabela oficial configuracoes_api
CREATE TABLE IF NOT EXISTS public.configuracoes_api (
    id TEXT PRIMARY KEY DEFAULT 'config_bb_engecema',
    contrato TEXT NOT NULL DEFAULT '99069',
    numero_contrato TEXT NOT NULL DEFAULT '99069',
    id_aplicacao TEXT NOT NULL DEFAULT '306878',
    application_id TEXT NOT NULL DEFAULT '306878',
    application_name TEXT NOT NULL DEFAULT 'GX PIX28 I99069',
    bb_client_id TEXT DEFAULT NULL,
    bb_client_secret TEXT DEFAULT NULL,
    bb_gw_app_key TEXT DEFAULT NULL,
    pix_key TEXT DEFAULT '05368602000110',
    scope TEXT DEFAULT 'cob.write cob.read pix.write pix.read',
    api_url TEXT DEFAULT 'https://api.bb.com.br',
    pix_base_url TEXT DEFAULT 'https://api-pix.bb.com.br/pix/v2',
    webhooks_url TEXT DEFAULT 'https://api-pix.bb.com.br/pix/v2/webhook/05368602000110',
    oauth_url TEXT DEFAULT 'https://oauth.bb.com.br/oauth/token',
    webhook_url TEXT DEFAULT 'https://global-exchange-zecy.onrender.com/api/webhook/pix',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.configuracoes_api ADD COLUMN IF NOT EXISTS pix_base_url TEXT DEFAULT 'https://api-pix.bb.com.br/pix/v2';
ALTER TABLE public.configuracoes_api ADD COLUMN IF NOT EXISTS webhooks_url TEXT DEFAULT 'https://api-pix.bb.com.br/pix/v2/webhook/05368602000110';

-- Habilita RLS e permite acesso à tabela de credenciais somente ao backend privilegiado
ALTER TABLE public.configuracoes_api ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Permitir tudo para configuracoes_api" ON public.configuracoes_api;
DROP POLICY IF EXISTS "Permitir leitura pública configuracoes_api" ON public.configuracoes_api;
DROP POLICY IF EXISTS "Permitir escrita configuracoes_api" ON public.configuracoes_api;
DROP POLICY IF EXISTS "service_role_full_configuracoes_api" ON public.configuracoes_api;
DO $$
DECLARE existing_policy RECORD;
BEGIN
    FOR existing_policy IN
        SELECT policyname FROM pg_policies
        WHERE schemaname = 'public' AND tablename = 'configuracoes_api'
    LOOP
        EXECUTE format('DROP POLICY %I ON public.configuracoes_api', existing_policy.policyname);
    END LOOP;
END;
$$;
REVOKE ALL PRIVILEGES ON TABLE public.configuracoes_api FROM PUBLIC, anon, authenticated;
GRANT ALL PRIVILEGES ON TABLE public.configuracoes_api TO service_role;
CREATE POLICY "service_role_full_configuracoes_api"
    ON public.configuracoes_api FOR ALL
    TO service_role
    USING (true)
    WITH CHECK (true);

-- 3. Força o Reset Absoluto (valores vazios/NULL) e restaura URLs oficiais Pix V2 para a aplicação 306878 (Contrato 99069)
INSERT INTO public.configuracoes_api (
    id,
    contrato,
    numero_contrato,
    id_aplicacao,
    application_id,
    application_name,
    bb_client_id,
    bb_client_secret,
    bb_gw_app_key,
    pix_key,
    scope,
    pix_base_url,
    webhooks_url,
    updated_at
) VALUES (
    'config_bb_engecema',
    '99069',
    '99069',
    '306878',
    '306878',
    'GX PIX28 I99069',
    NULL,
    NULL,
    NULL,
    '05368602000110',
    'cob.write cob.read pix.write pix.read',
    'https://api-pix.bb.com.br/pix/v2',
    'https://api-pix.bb.com.br/pix/v2/webhook/05368602000110',
    NOW()
)
ON CONFLICT (id) DO UPDATE SET
    bb_client_id = NULL,
    bb_client_secret = NULL,
    bb_gw_app_key = NULL,
    contrato = '99069',
    numero_contrato = '99069',
    id_aplicacao = '306878',
    application_id = '306878',
    application_name = 'GX PIX28 I99069',
    pix_base_url = 'https://api-pix.bb.com.br/pix/v2',
    webhooks_url = 'https://api-pix.bb.com.br/pix/v2/webhook/05368602000110',
    updated_at = NOW();

-- 4. Notifica o PostgREST para recarregar o schema cache imediatamente
NOTIFY pgrst, 'reload schema';

SELECT 'Varredura e reset absoluto de credenciais do Banco do Brasil concluído com sucesso para Contrato 99069 (Aplicação 306878)!' AS resultado;
