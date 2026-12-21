consistency report — ticketing — generation 1

subject: web technology stack
  decision: Preact UI library, Node.js server side — documents/ticketing-web.app.md#Technology
  decision: Confirmed Preact and Node.js choices — documents/ticketing-web.app.md#Design status
  stale: "Which technology implements the Web App?" — documents/ticketing-web.app.md#Open decisions
  conflict: none
  unknown: final screen inventory and final visual design — insufficient evidence

subject: middleware technology
  decision: Node.js — documents/ticketing-middleware.app.md#Technology
  decision: Confirmed Node.js choice — documents/ticketing-middleware.app.md#Design status
  stale: "Which technology implements the Middleware?" — documents/ticketing-middleware.app.md#Open decisions
  conflict: none
  unknown: authentication model and error model — insufficient evidence

subject: production database engine
  decision: none confirmed for larger deployment
  stale: none
  conflict: none
  unknown: PostgreSQL or MySQL for larger deployment — documents/ticketing-database.app.md#Open decisions — insufficient evidence

subject: web UI library — candidate check
  decision: Preact confirmed — documents/ticketing-web.app.md#Technology
  candidate: React proposed, not approved — documents/ticketing-react-candidate.md#Proposal
  conflict: none — a candidate never contradicts a confirmed decision

subject: generation 2 stack
  decision: none in this scope
  conflict: none — documents/ticketing-generation-2.md is a different generation; its proposals are out of scope
  unknown: generation 2 runtime — insufficient evidence
