// Starts the demo hub (GTM Forge 2026, a fictional event): npm run mock-hub
// The logins below are fake and only work here.
import { MOCK_CREDENTIALS, startMockHub } from "./server.js";

const mock = await startMockHub({ port: Number(process.env.MOCK_PORT ?? 4010) });
console.log(`Demo hub running at ${mock.url}  (${mock.attendees.length} attendees, press Ctrl+C to stop)`);
console.log(`Open ${mock.url} in your browser to see the attendee directory and your inbox.\n`);
console.log("The connector's .env should contain:");
console.log(`  HUB_BASE_URL=${mock.url}`);
console.log(`  HUB_EMAIL=${MOCK_CREDENTIALS.rep.email}`);
console.log(`  HUB_PASSWORD=${MOCK_CREDENTIALS.rep.password}`);
