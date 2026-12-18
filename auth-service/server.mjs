import { createHandler, serverFor } from './service.mjs';
const handler = createHandler({ publicBaseUrl: process.env.PUBLIC_BASE_URL, clientId: process.env.GOOGLE_CLIENT_ID, clientSecret: process.env.GOOGLE_CLIENT_SECRET, accessKey: process.env.BROKER_ACCESS_KEY, stateKey: process.env.STATE_KEY });
serverFor(handler).listen(Number(process.env.PORT ?? 8080), '0.0.0.0');
