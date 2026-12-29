const fs = require("fs");
class Resend { constructor() { this.emails = { send: async (m) => { fs.appendFileSync("/tmp/rx3/sent.jsonl", JSON.stringify(m) + "\n"); return { data: { id: "x" }, error: null }; } }; } }
module.exports = { Resend };
