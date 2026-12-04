-- 0046_merchant_pay_details_returns_store_link.sql
--
-- The Deposit page needs the DGateway store link to offer the "Card / link" tab.
-- It reads it from gaming_settings.deposit_link_url (added in 0044) through the
-- same public RPC the merchant-code tab already uses, so there is one settings
-- read for the whole screen rather than one per tab.
--
-- Returns '' rather than null when unset: the client renders "not configured" on
-- an empty string, and a null would have to be re-checked in two places.
--
-- NOTE ON THE NAMES `merchant_min_px` / `merchant_max_px`: despite the suffix these
-- hold the merchant-code limits in the old 10-per-shilling PX convention, which is
-- why this function divides by 10 to produce `min_ugx`. That predates the currency
-- rewrite and is deliberately NOT changed here -- altering the divisor would move
-- the live deposit floor and ceiling by a factor of ten. A balance is shillings;
-- these two settings columns are the one place still on the old scale.

create or replace function public.merchant_pay_details()
returns jsonb
language plpgsql
stable security definer
set search_path to 'public'
as $function$
declare
  v_enabled boolean;
  v_code    text;
  v_name    text;
  v_net     text;
  v_min     bigint;
  v_max     bigint;
  v_link    text;
begin
  select coalesce(merchant_pay_enabled, true),
         coalesce(merchant_pay_code, ''),
         coalesce(merchant_pay_name, ''),
         coalesce(merchant_pay_network, 'MTN'),
         coalesce(merchant_min_px, 0),
         coalesce(merchant_max_px, 0),
         coalesce(deposit_link_url, '')
    into v_enabled, v_code, v_name, v_net, v_min, v_max, v_link
    from gaming_settings limit 1;

  return jsonb_build_object(
    'enabled', coalesce(v_enabled, true),
    'code', v_code,
    'account_name', v_name,
    'network', v_net,
    'min_ugx', coalesce(v_min, 0) / 10,
    'max_ugx', coalesce(v_max, 0) / 10,
    'deposit_link_url', coalesce(v_link, '')
  );
end $function$;
