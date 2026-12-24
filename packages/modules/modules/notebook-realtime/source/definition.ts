import { definition as provider } from '../../notebook/source/definition.js';
import { realtimeDefinition } from '../../../src/authoring/realtime.js';

export const definition = realtimeDefinition({
  module     : 'https://enbox.id/modules/notebook-realtime/v1',
  schemaBase : 'https://enbox.id/schemas/notebook-realtime/v1',
  metadata   : {
    title         : 'Notebook Realtime',
    description   : 'Live editing sessions attached to an existing notebook page.',
    agentGuidance : 'The owner maintains rendezvous metadata; authorized writers create their own peer-session records. Open live editing for an existing Notebook page. Reuse its membership and generate session keys through the realtime client. Use the existing Notebook page context; the advertisement is a singleton projection. Out of scope: Treating transient realtime state as the durable note body or a session peerKey as a private key.',
  },
  provider,
  alias      : 'notebook',
  parentPath : 'notebook/page',
  attachment : 'page',
  readers    : ['notebook/page/admin', 'notebook/page/editor', 'notebook/page/viewer'],
  writers    : ['notebook/page/admin', 'notebook/page/editor'],
});
