/* The /digital folder holds the paid download files. Nobody can open them directly —
   they are only handed out by /api/download after Stripe confirms the order is paid. */
export const onRequest = () => new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } });
