/* global Web3 */

const CONTRACT_ARTIFACT = "FreelanceMarketplace.json";
const DEBUG = true;

// Optional manual override if artifact lookup ever fails
const FALLBACK_CONTRACT_ADDRESS = ""; // leave empty normally

const App = {
  web3: null,
  provider: null,
  account: null,
  chainIdHex: null,
  netId: null, // from eth.net

  artifact: null,
  contract: null,
  contractAddress: null,

  // polling
  lastEventBlock: 0,
  pollHandle: null,

  // selected job
  _selectedJobId: null,

  // ---------- UI helpers ----------
  debug(...args) { if (DEBUG) console.log("[App]", ...args); },
  warn(...args) { console.warn("[App]", ...args); },
  error(...args) { console.error("[App]", ...args); },
  setLoader(msg) {
    const el = document.getElementById("loader-msg");
    if (el) el.innerText = msg || "";
  },
  showContent() {
    const loader = document.getElementById("loader");
    const content = document.getElementById("content");
    if (loader) loader.style.display = "none";
    if (content) content.classList.remove("hidden");
  },
  hideContent() {
    const loader = document.getElementById("loader");
    const content = document.getElementById("content");
    if (loader) loader.style.display = "block";
    if (content) content.classList.add("hidden");
  },
  setText(id, value) {
    const el = document.getElementById(id);
    if (el) el.innerText = value == null ? "" : String(value);
  },
  show(id) { const el = document.getElementById(id); if (el) el.classList.remove("hidden"); },
  hide(id) { const el = document.getElementById(id); if (el) el.classList.add("hidden"); },
  fatal(err) { this.error(err); this.hideContent(); this.setLoader(`Fatal error: ${err && err.message ? err.message : err}`); },

  // ---------- Web3 helpers ----------
  async getChainId() { return await window.ethereum.request({ method: "eth_chainId" }); },
  async getNetId() { return await this.web3.eth.net.getId(); },
  async getCode(addr) { return await this.web3.eth.getCode(addr); },
  toWei(eth) { return this.web3.utils.toWei(String(eth || "0"), "ether"); },
  fromWei(wei) { return this.web3.utils.fromWei(String(wei || "0"), "ether"); },

  hasMethod(name) { return !!(this.contract && this.contract.methods && this.contract.methods[name]); },

  statusLabel(n) {
    const m = { 0: "Open", 1: "InProgress", 2: "Submitted", 3: "Disputed", 4: "Closed", 5: "Resolved" };
    return m[Number(n)] ?? `Status(${n})`;
  },

  // Read a job and normalize fields
  async readJob(jobId) {
    if (!this.hasMethod("getJob") && !this.hasMethod("jobs")) {
      throw new Error("Contract accessor getJob/jobs missing");
    }
    this.debug("readJob", { jobId, usingGetJob: this.hasMethod("getJob") });
    const j = this.hasMethod("getJob")
      ? await this.contract.methods.getJob(jobId).call({ from: this.account })
      : await this.contract.methods.jobs(jobId).call({ from: this.account });

    return {
      jobId: Number(j.id ?? j[0] ?? jobId),
      title: j.title ?? j[1] ?? "",
      category: j.category ?? j[2] ?? "",
      budgetWei: j.budgetWei ?? j[3] ?? "0",
      deadline: Number(j.deadline ?? j[4] ?? 0),
      client: j.client ?? j[5] ?? "0x0000000000000000000000000000000000000000",
      freelancer: j.freelancer ?? j[6] ?? "0x0000000000000000000000000000000000000000",
      status: Number(j.status ?? j[7] ?? 0),
      escrowWei: j.escrowWei ?? j[8] ?? "0",
      chosenBidIndex: Number(j.chosenBidIndex ?? j[9] ?? 2 ** 256 - 1),
      submitted: Boolean(j.submitted ?? j[10] ?? false)
    };
  },

  prettyRole(roleValue) {
    const n = Number(roleValue);
    if (Number.isNaN(n)) return String(roleValue);
    switch (n) { case 0: return "Unregistered"; case 1: return "Client"; case 2: return "Freelancer"; case 3: return "Arbiter"; default: return `Role(${n})`; }
  },

  // ---------- Init ----------
  async init() {
    this.hideContent();
    this.setLoader("Loading…");

    this.debug("Init start");
    if (!window.ethereum) throw new Error("MetaMask not found.");
    this.provider = window.ethereum;
    this.web3 = new Web3(this.provider);
    this.debug("Web3 provider set", this.provider);

    // account access
    this.setLoader("Requesting wallet connection…");
    const accounts = await window.ethereum.request({ method: "eth_requestAccounts" });
    if (!accounts || !accounts.length) throw new Error("No accounts returned by MetaMask.");
    this.account = accounts[0];
    this.debug("Accounts", accounts);

    // ids
    this.chainIdHex = await this.getChainId();
    this.netId = await this.getNetId();
    this.debug("Chain/Net", { chainId: this.chainIdHex, netId: this.netId, account: this.account });

    // react to changes
    window.ethereum.on("accountsChanged", (accs) => {
      this.debug("accountsChanged", accs);
      if (accs && accs.length) { this.account = accs[0]; this.refresh().catch(this.error.bind(this)); }
    });
    window.ethereum.on("chainChanged", () => window.location.reload());

    await this.loadContract();
    await this.bindUIOnce();
    await this.refresh();

    // event polling (HTTP provider)
    this.startEventPolling();
    this.showContent();
  },

  async loadContract() {
    this.setLoader("Loading contract artifact…");
    this.debug("Fetching artifact", CONTRACT_ARTIFACT);
    const res = await fetch(CONTRACT_ARTIFACT, { cache: "no-store" });
    if (!res.ok) throw new Error(`Cannot load ${CONTRACT_ARTIFACT}. Is ./build/contracts served?`);
    this.artifact = await res.json();
    this.debug("Artifact loaded", { hasAbi: !!this.artifact.abi, networkKeys: Object.keys(this.artifact.networks || {}) });

    const networks = this.artifact.networks || {};
    const netIdStr = String(this.netId);
    const deployed = networks[netIdStr];
    const networkKeys = Object.keys(networks);
    let addressFromArtifact = deployed && deployed.address;

    if (!addressFromArtifact && networkKeys.length === 1) {
      const onlyNetId = networkKeys[0];
      addressFromArtifact = networks[onlyNetId] && networks[onlyNetId].address;
      this.warn("NetId mismatch; using only available artifact network", {
        currentNetId: netIdStr,
        artifactNetId: onlyNetId,
        address: addressFromArtifact
      });
    } else if (!addressFromArtifact) {
      this.warn("No artifact address for netId", { currentNetId: netIdStr, availableNetIds: networkKeys });
    }

    this.contractAddress = addressFromArtifact || FALLBACK_CONTRACT_ADDRESS;

    if (!this.contractAddress || !this.contractAddress.startsWith("0x")) {
      throw new Error("No valid contract address (artifact + fallback both empty).");
    }

    this.setLoader(`Checking deployed code at ${this.contractAddress}…`);
    this.debug("Checking code at", this.contractAddress);
    const code = await this.getCode(this.contractAddress);
    if (!code || code === "0x" || code === "0x0") {
      throw new Error(
        `No contract code at ${this.contractAddress}. Check MetaMask network, migration, or address.`
      );
    }

    this.contract = new this.web3.eth.Contract(this.artifact.abi, this.contractAddress);
    this.debug("Contract ready", this.contractAddress);
  },

  // ---------- Event polling ----------
  async startEventPolling() {
    try {
      this.lastEventBlock = await this.web3.eth.getBlockNumber();
    } catch (e) {
      this.warn("Could not get latest block:", e);
      this.lastEventBlock = 0;
    }
    if (this.pollHandle) clearInterval(this.pollHandle);
    this.pollHandle = setInterval(async () => {
      try {
        const latest = await this.web3.eth.getBlockNumber();
        if (latest <= this.lastEventBlock) return;
        // fetch all since last + 1
        const events = await this.contract.getPastEvents("allEvents", {
          fromBlock: this.lastEventBlock + 1,
          toBlock: latest
        });
        if (events.length) {
          this.debug("Events", events);
          await this.refresh();
        }
        this.lastEventBlock = latest;
      } catch (err) {
        this.warn("Event poll error:", err);
      }
    }, 2000);
  },

  // ---------- UI refresh ----------
  async refresh() {
    this.setLoader("Refreshing…");
    this.debug("Refresh start", { account: this.account, contract: this.contractAddress });
    this.setText("accountAddress", this.account);

    // get user profile
    let roleLabel = "Unregistered";
    let rep = "0";
    try {
      const u = await this.contract.methods.users(this.account).call({ from: this.account });
      const role = u.role ?? u[1] ?? 0;
      roleLabel = this.prettyRole(role);
      rep = String(u.reputation ?? u[2] ?? "0");
      this.debug("User profile", { role, roleLabel, rep });
    } catch (e) {
      this.warn("users() read failed", e);
    }
    this.setText("roleLabel", roleLabel);
    this.setText("repLabel", rep);
    this.setText("feesLabel", "—");
    this.setText("arbFeesEth", "—");

    try {
      const feePoolWei = await this.contract.methods.feePool().call({ from: this.account });
      const feesEth = `${this.fromWei(feePoolWei)} ETH`;
      this.setText("feesLabel", feesEth);
      this.setText("arbFeesEth", feesEth);
    } catch (e) {
      this.warn("feePool read failed", e);
    }

    try {
      const escrowWei = await this.computeEscrowLocked();
      this.setText("escrowLabel", `${this.fromWei(escrowWei.toString())} ETH`);
    } catch (e) {
      this.warn("escrow locked calc failed", e);
      this.setText("escrowLabel", "—");
    }

    // show/hide panels
    const isClient = roleLabel === "Client";
    const isFreelancer = roleLabel === "Freelancer";
    const isArbiter = roleLabel === "Arbiter";

    // registration visible if not registered
    this.show("registrationCard");
    if (roleLabel !== "Unregistered") this.hide("registrationCard");

    if (isClient) {
      this.show("clientPanel");
      this.show("clientJobsBox");
      await this.loadClientJobs();
    } else {
      this.hide("clientPanel");
      this.hide("clientJobsBox");
    }
    if (isFreelancer) {
      this.show("freelancerPanel");
      await this.loadFreelancerJobs();
    } else {
      this.hide("freelancerPanel");
    }
    if (isArbiter) {
      this.show("arbiterPanel");
      await this.loadDisputes();
    } else {
      this.hide("arbiterPanel");
    }

    await this.loadMarketplace(); // Open jobs only
    if (this._selectedJobId) {
      try {
        await this.renderJobDetails(this._selectedJobId);
      } catch (e) {
        this.warn("Selected job refresh failed", e);
      }
    }
    this.setLoader("Ready.");
  },

  // ---------- Lists ----------
  async jobCount() {
    try {
      return Number(await this.contract.methods.jobCount().call({ from: this.account }));
    } catch (e) { console.warn("jobCount read", e); return 0; }
  },

  async computeEscrowLocked() {
    const total = await this.jobCount();
    let escrowWei = 0n;
    for (let id = 1; id <= total; id++) {
      const job = await this.readJob(id);
      // Escrow is only meaningful once a hire happens.
      if (job.status === 1 || job.status === 2 || job.status === 3) {
        escrowWei += BigInt(job.escrowWei || "0");
      }
    }
    return escrowWei;
  },

  async loadMarketplace() {
    const tbody = document.getElementById("jobsTable");
    if (!tbody) return;
    tbody.innerHTML = "";

    const total = await this.jobCount();
    const rows = [];
    const cats = new Set(["ALL"]);

    for (let id = 1; id <= total; id++) {
      const job = await this.readJob(id);
      cats.add(job.category || "Other");
      if (job.status !== 0) continue; // only Open
      rows.push(job);
    }

    // populate category dropdown (unique values)
    const sel = document.getElementById("categoryFilter");
    if (sel) {
      const prev = sel.value || "ALL";
      sel.innerHTML = "";
      [...cats].forEach(c => {
        const opt = document.createElement("option");
        opt.value = c;
        opt.textContent = c;
        sel.appendChild(opt);
      });
      sel.value = [...cats].includes(prev) ? prev : "ALL";
      if (!sel._wired) {
        sel._wired = true;
        sel.addEventListener("change", () => this.loadMarketplace());
      }
    }

    // filter by category
    const chosen = sel ? sel.value : "ALL";
    const filtered = rows.filter(j => chosen === "ALL" || (j.category || "").toLowerCase() === chosen.toLowerCase());

    // sort by highest budget first
    filtered.sort((a,b) => BigInt(b.budgetWei) > BigInt(a.budgetWei) ? 1 : -1);

    const html = filtered.map(j => `
      <tr>
        <td>${j.jobId}</td>
        <td>${j.title}</td>
        <td>${j.category}</td>
        <td>${this.fromWei(j.budgetWei)} ETH</td>
        <td>${this.statusLabel(j.status)}</td>
        <td><button class="btn btn-sm btn-outline-primary" data-view="${j.jobId}">View</button></td>
      </tr>
    `).join("");

    tbody.innerHTML = html || `<tr><td colspan="6" class="text-muted">No open jobs.</td></tr>`;

    // wire
    tbody.querySelectorAll("[data-view]").forEach(btn => {
      btn.addEventListener("click", async (e) => {
        const id = Number(e.currentTarget.getAttribute("data-view"));
        this._selectedJobId = id;
        await this.renderJobDetails(id);
      });
    });
  },

  async loadClientJobs() {
    const tbody = document.getElementById("clientJobsTable");
    if (!tbody) return;
    tbody.innerHTML = "";

    const total = await this.jobCount();
    const rows = [];

    for (let id = 1; id <= total; id++) {
      const job = await this.readJob(id);
      if (job.client.toLowerCase() !== this.account.toLowerCase()) continue;
      const escrowEth = this.fromWei(job.escrowWei || "0");
      rows.push(`
        <tr>
          <td>${job.jobId}</td>
          <td>${job.title}</td>
          <td>${this.statusLabel(job.status)}</td>
          <td>${escrowEth} ETH</td>
          <td>
            <button class="btn btn-sm btn-outline-primary" data-view="${job.jobId}">View</button>
            ${(job.status === 2) ? `<button class="btn btn-sm btn-success" data-approve="${job.jobId}">Approve</button>` : ``}
            ${(job.status === 1 || job.status === 2) ? `<button class="btn btn-sm btn-warning" data-dispute="${job.jobId}">Dispute</button>` : ``}
          </td>
        </tr>
      `);
    }

    tbody.innerHTML = rows.join("") || `<tr><td colspan="5" class="text-muted">You have not posted any jobs.</td></tr>`;

    tbody.querySelectorAll("[data-view]").forEach(btn => btn.addEventListener("click", async (e) => {
      const id = Number(e.currentTarget.getAttribute("data-view"));
      this._selectedJobId = id; await this.renderJobDetails(id);
    }));
    tbody.querySelectorAll("[data-approve]").forEach(btn => btn.addEventListener("click", async (e) => {
      const id = Number(e.currentTarget.getAttribute("data-approve"));
      await this.contract.methods.approveWork(id).send({ from: this.account });
      await this.refresh();
    }));
    tbody.querySelectorAll("[data-dispute]").forEach(btn => btn.addEventListener("click", async (e) => {
      const id = Number(e.currentTarget.getAttribute("data-dispute"));
      await this.contract.methods.raiseDispute(id).send({ from: this.account });
      await this.refresh();
    }));
  },

  async loadFreelancerJobs() {
    const tbody = document.getElementById("myJobsTable");
    if (!tbody) return;
    tbody.innerHTML = "";

    const total = await this.jobCount();
    const rows = [];

    for (let id = 1; id <= total; id++) {
      const job = await this.readJob(id);
      if (job.freelancer.toLowerCase() !== this.account.toLowerCase()) continue;
      const canSubmit = (job.status === 1); // InProgress
      rows.push(`
        <tr>
          <td>${job.jobId}</td>
          <td>${job.title}</td>
          <td>${this.statusLabel(job.status)}</td>
          <td>
            <button class="btn btn-sm btn-outline-primary" data-view="${job.jobId}">View</button>
            ${canSubmit ? `<button class="btn btn-sm btn-primary" data-submit="${job.jobId}">Submit Work</button>` : ``}
          </td>
        </tr>
      `);
    }

    tbody.innerHTML = rows.join("") || `<tr><td colspan="4" class="text-muted">No hired jobs.</td></tr>`;

    tbody.querySelectorAll("[data-view]").forEach(btn => btn.addEventListener("click", async (e) => {
      const id = Number(e.currentTarget.getAttribute("data-view"));
      this._selectedJobId = id; await this.renderJobDetails(id);
    }));
    tbody.querySelectorAll("[data-submit]").forEach(btn => btn.addEventListener("click", async (e) => {
      const id = Number(e.currentTarget.getAttribute("data-submit"));
      await this.contract.methods.submitWork(id).send({ from: this.account });
      await this.refresh();
    }));
  },

  async loadDisputes() {
    const tbody = document.getElementById("disputesTable");
    if (!tbody) return;
    tbody.innerHTML = "";

    const total = await this.jobCount();
    const rows = [];

    for (let id = 1; id <= total; id++) {
      const job = await this.readJob(id);
      if (job.status !== 3) continue; // Disputed
      rows.push(`
        <tr>
          <td>${job.jobId}</td>
          <td>${job.title}</td>
          <td class="mono">${job.client}</td>
          <td class="mono">${job.freelancer}</td>
          <td>${this.fromWei(job.escrowWei)} ETH</td>
          <td>
            <button class="btn btn-sm btn-success" data-resolve="${job.jobId}" data-pay="1">Pay Freelancer</button>
            <button class="btn btn-sm btn-secondary" data-resolve="${job.jobId}" data-pay="0">Refund Client</button>
          </td>
        </tr>
      `);
    }

    tbody.innerHTML = rows.join("") || `<tr><td colspan="6" class="text-muted">No disputes.</td></tr>`;

    tbody.querySelectorAll("[data-resolve]").forEach(btn => btn.addEventListener("click", async (e) => {
      const id = Number(e.currentTarget.getAttribute("data-resolve"));
      const pay = e.currentTarget.getAttribute("data-pay") === "1";
      await this.contract.methods.resolveDispute(id, pay).send({ from: this.account });
      await this.refresh();
    }));

    // withdraw fees
    const btnW = document.getElementById("btnWithdraw");
    if (btnW && !btnW._wired) {
      btnW._wired = true;
      btnW.addEventListener("click", async () => {
        try {
          const eth = document.getElementById("withdrawEth").value.trim();
          const wei = this.toWei(eth || "0");
          await this.contract.methods.withdrawFees(wei).send({ from: this.account });
          await this.refresh();
        } catch (e) {
          console.error(e);
          const el = document.getElementById("withdrawError");
          if (el) el.innerText = e.message || String(e);
        }
      });
    }
  },

  // ---------- Job details & actions ----------
  async renderJobDetails(jobId) {
    const box = document.getElementById("jobDetails");
    if (!box) return;

    const job = await this.readJob(jobId);
    const escrow = BigInt(job.escrowWei || "0");
    const isClient = (job.client.toLowerCase() === this.account.toLowerCase());
    const isHiredFreelancer = (job.freelancer.toLowerCase() === this.account.toLowerCase());

    document.getElementById("jobDetailsText").innerHTML = `
      <div><b>ID:</b> ${job.jobId}</div>
      <div><b>Title:</b> ${job.title}</div>
      <div><b>Category:</b> ${job.category}</div>
      <div><b>Budget:</b> ${this.fromWei(job.budgetWei)} ETH</div>
      <div><b>Status:</b> ${this.statusLabel(job.status)}</div>
      <div><b>Client:</b> <span class="mono">${job.client}</span></div>
      <div><b>Freelancer:</b> <span class="mono">${job.freelancer}</span></div>
    `;

    // escrow badge
    const esc = document.getElementById("escrowBadge");
    if (escrow > 0n) esc.classList.remove("hidden"); else esc.classList.add("hidden");

    // bids list
    const tbody = document.getElementById("bidsTable");
    tbody.innerHTML = "";
    let bidCount = 0;
    try {
      bidCount = Number(await this.contract.methods.getBidsCount(jobId).call({ from: this.account }));
    } catch (_) {}
    const rows = [];
    for (let i = 0; i < bidCount; i++) {
      const b = await this.contract.methods.getBid(jobId, i).call({ from: this.account });
      const bidder = b.freelancer ?? b[1];
      const amountWei = b.amountWei ?? b[2];
      const proposed = b.proposedTime ?? b[3];
      const chosen = b.chosen ?? b[4];
      rows.push(`
        <tr>
          <td>${i}</td>
          <td class="mono">${bidder}</td>
          <td>${this.fromWei(amountWei)} ETH ${chosen ? " (chosen)" : ""}</td>
          <td>${proposed}</td>
          <td>
            ${isClient && job.status === 0 && !chosen ? `<button class="btn btn-sm btn-success" data-hire="${i}" data-job="${jobId}" data-amount="${amountWei}">Hire & Escrow</button>` : ``}
          </td>
        </tr>
      `);
    }
    tbody.innerHTML = rows.join("") || `<tr><td colspan="5" class="text-muted">No bids yet.</td></tr>`;

    // bid form visibility
    const myProfile = await this.contract.methods.users(this.account).call({ from: this.account });
    const myRole = Number(myProfile.role ?? myProfile[1] ?? 0);
    const bidBox = document.getElementById("freelancerBidBox");
    if (myRole === 2 && job.status === 0 && !isClient) bidBox.classList.remove("hidden");
    else bidBox.classList.add("hidden");

    // client approve/dispute visibility
    const clientBox = document.getElementById("clientCompletionBox");
    if (isClient && (job.status === 1 || job.status === 2)) clientBox.classList.remove("hidden");
    else clientBox.classList.add("hidden");

    // wire up hire
    tbody.querySelectorAll("[data-hire]").forEach(btn => {
      btn.addEventListener("click", async (e) => {
        const idx = Number(e.currentTarget.getAttribute("data-hire"));
        const jId = Number(e.currentTarget.getAttribute("data-job"));
        const amountWei = e.currentTarget.getAttribute("data-amount");
        await this.contract.methods.hire(jId, idx).send({ from: this.account, value: amountWei });
        await this.refresh();
        this._selectedJobId = jId; await this.renderJobDetails(jId);
      });
    });

    // wire approve/dispute
    const btnApprove = document.getElementById("btnApprove");
    const btnDispute = document.getElementById("btnDispute");
    if (btnApprove) btnApprove.onclick = async () => { await this.contract.methods.approveWork(jobId).send({ from: this.account }); await this.refresh(); };
    if (btnDispute) btnDispute.onclick = async () => { await this.contract.methods.raiseDispute(jobId).send({ from: this.account }); await this.refresh(); };

    // submit work (if freelancer views details, we already offer in table)
    box.classList.remove("hidden");

    // Place bid handler
    const btnPlace = document.getElementById("btnPlaceBid");
    if (btnPlace && !btnPlace._wired) {
      btnPlace._wired = true;
      btnPlace.addEventListener("click", async () => {
        try {
          const amtEth = document.getElementById("bidAmountEth").value.trim();
          const days = document.getElementById("bidTime").value.trim();
          const wei = this.toWei(amtEth || "0");
          // enforce simple UI validation against job budget
          const j = await this.readJob(this._selectedJobId);
          if (BigInt(wei) > BigInt(j.budgetWei)) {
            document.getElementById("bidError").innerText = "Bid exceeds job budget.";
            return;
          }
          await this.contract.methods.placeBid(this._selectedJobId, wei, Number(days || "0")).send({ from: this.account });
          await this.renderJobDetails(this._selectedJobId);
          await this.refresh();
        } catch (e) {
          console.error(e);
          const el = document.getElementById("bidError");
          if (el) el.innerText = e.message || String(e);
        }
      });
    }
  },

  // ---------- Bind UI (one time) ----------
  async bindUIOnce() {
    if (this._bound) return;
    this._bound = true;

    // Register
    const btnRegister = document.getElementById("btnRegister");
    if (btnRegister) {
      btnRegister.addEventListener("click", async () => {
        try {
          const name = (document.getElementById("regName").value || "").trim();
          const role = (document.getElementById("regRole").value || "").trim();
          if (!name) throw new Error("Enter a name.");
          if (!role) throw new Error("Select a role.");

          if (role === "client") {
            await this.contract.methods.registerClient(name).send({ from: this.account });
          } else {
            await this.contract.methods.registerFreelancer(name).send({ from: this.account });
          }
          await this.refresh();
        } catch (e) {
          console.error(e);
          const el = document.getElementById("regError");
          if (el) el.innerText = e.message || String(e);
        }
      });
    }

    // Post job
    const btnPost = document.getElementById("btnPostJob");
    if (btnPost) {
      btnPost.addEventListener("click", async () => {
        try {
          const title = document.getElementById("jobTitle").value.trim();
          const category = document.getElementById("jobCategory").value.trim();
          const budgetEth = document.getElementById("jobBudgetEth").value.trim();
          const dateStr = document.getElementById("jobDate").value; // yyyy-mm-dd
          if (!title || !category || !budgetEth || !dateStr) throw new Error("Fill all fields.");
          const deadline = Math.floor(new Date(dateStr + "T23:59:59").getTime() / 1000);
          const budgetWei = this.toWei(budgetEth);
          await this.contract.methods.postJob(title, category, budgetWei, deadline).send({ from: this.account });
          await this.refresh();
        } catch (e) {
          console.error(e);
          const el = document.getElementById("postJobError");
          if (el) el.innerText = e.message || String(e);
        }
      });
    }

    // filter change already wired in loadMarketplace
  },
};

// Expose to console for quick debugging
window.App = App;
window.addEventListener("load", () => App.init().catch(e => App.fatal(e)));
