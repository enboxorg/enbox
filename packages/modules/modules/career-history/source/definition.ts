import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/career-history/v1',
  published : true,
  metadata  : {
    title         : 'Career History',
    description   : 'Employment and education the user states or imports from a résumé.',
    agentGuidance : 'Create one record for each stated role or period of study. Apply corrections to the matched entry, keeping dates at the precision given. Keep course lists and highlights inside their JSON Resume entry. Use the selected role or study record. Otherwise compare employer and position, or institution and program, together with the supplied period. Two roles at one employer and two programs at one school may be separate records. Ask when several match. A job application or desired role does not establish employment. A plan to enroll belongs to Goals. Keep partial dates at their supplied precision. Out of scope: “I hope to study geography” is a learning goal. “Remind me to apply” is a task. A question about a career path establishes neither work experience nor enrollment; A coworker’s biography belongs to their contact only with a separate explicit request. A signed qualification belongs in Credentials.',
  },
  types: {
    work: {
      schema             : 'https://enbox.id/modules/career-history/v1/schemas/work',
      dataFormats        : ['application/json'],
      encryptionRequired : true,
    },
    education: {
      schema             : 'https://enbox.id/modules/career-history/v1/schemas/education',
      dataFormats        : ['application/json'],
      encryptionRequired : true,
    },
  },
  structure: {
    work      : { $publishable: true, $size: { max: 131072 } },
    education : { $publishable: true, $size: { max: 131072 } },
  },
} as const satisfies ModuleDefinition;
