import { MAS } from './main';

const [sessionId, agentId] = Bun.argv.slice(2);
const { sessionId: id } = await new MAS().chat(undefined, null, sessionId, agentId);
if (id) console.log(`Session: ${id}`);
