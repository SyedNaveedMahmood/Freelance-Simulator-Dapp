// SPDX-License-Identifier: MIT
pragma solidity ^0.8.16;

/**
 * Decentralized Freelance Marketplace with Escrow
 * - Roles: Arbiter (deployer), Client, Freelancer
 * - Reputation for freelancers
 * - Post job, bid, hire with escrow, submit, approve w/ dynamic fee, disputes, resolution, fee withdraw
 */
contract FreelanceMarketplace {
    enum Role { None, Client, Freelancer, Arbiter }
    enum Status { Open, InProgress, Submitted, Disputed, Closed, Resolved }

    struct User {
        string name;
        Role role;
        uint256 reputation;  // only used for freelancers
        bool exists;
    }

    struct Bid {
        uint256 jobId;
        address freelancer;
        uint256 amountWei;
        uint256 proposedTime; // days
        bool chosen;
    }

    struct Job {
        uint256 id;
        string title;
        string category;
        uint256 budgetWei;
        uint256 deadline;     // unix timestamp
        address client;
        address freelancer;
        Status status;
        uint256 escrowWei;
        uint256 chosenBidIndex; // index in bidsOf[id], or type(uint256).max when none
        bool submitted;
    }

    address public immutable arbiter;
    uint256 public feePool;
    uint256 public jobCount;

    mapping(address => User) public users;
    mapping(uint256 => Job) public jobs;
    mapping(uint256 => Bid[]) private bidsOf;

    // -------- Events --------
    event Registered(address indexed user, Role role, string name);
    event JobPosted(uint256 indexed jobId, address indexed client, string title, string category, uint256 budgetWei, uint256 deadline);
    event BidPlaced(uint256 indexed jobId, address indexed freelancer, uint256 amountWei, uint256 proposedTime);
    event Hired(uint256 indexed jobId, address indexed client, address indexed freelancer, uint256 amountWei);
    event WorkSubmitted(uint256 indexed jobId, address indexed freelancer);
    event WorkApproved(uint256 indexed jobId, address indexed client, uint256 paidWei, uint256 feeWei);
    event JobDisputed(uint256 indexed jobId, address indexed client);
    event DisputeResolved(uint256 indexed jobId, bool paidFreelancer, uint256 transferWei, uint256 feeWei);
    event FeesWithdrawn(address indexed arbiter, uint256 amountWei);

    // -------- Constructor --------
    constructor(string memory arbiterName) {
        arbiter = msg.sender;
        users[msg.sender] = User({
            name: arbiterName,
            role: Role.Arbiter,
            reputation: 0,
            exists: true
        });
        emit Registered(msg.sender, Role.Arbiter, arbiterName);
    }

    // -------- Modifiers --------
    modifier onlyArbiter() {
        require(msg.sender == arbiter, "Only arbiter");
        _;
    }

    modifier onlyClient() {
        require(users[msg.sender].role == Role.Client, "Only client");
        _;
    }

    modifier onlyFreelancer() {
        require(users[msg.sender].role == Role.Freelancer, "Only freelancer");
        _;
    }

    // -------- Registration --------
    function registerClient(string calldata name) external {
        User storage u = users[msg.sender];
        require(u.role != Role.Freelancer, "Address already freelancer");
        require(!u.exists || u.role == Role.None, "Already registered");
        users[msg.sender] = User({ name: name, role: Role.Client, reputation: 0, exists: true });
        emit Registered(msg.sender, Role.Client, name);
    }

    function registerFreelancer(string calldata name) external {
        User storage u = users[msg.sender];
        require(u.role != Role.Client, "Address already client");
        require(!u.exists || u.role == Role.None, "Already registered");
        users[msg.sender] = User({ name: name, role: Role.Freelancer, reputation: 100, exists: true });
        emit Registered(msg.sender, Role.Freelancer, name);
    }

    // -------- Jobs & Bids --------
    function postJob(
        string calldata title,
        string calldata category,
        uint256 budgetWei,
        uint256 deadline
    ) external onlyClient returns (uint256 jobId) {
        require(budgetWei > 0, "Budget must be > 0");
        require(deadline > block.timestamp, "Deadline must be in future");

        jobId = ++jobCount;
        Job storage j = jobs[jobId];
        j.id = jobId;
        j.title = title;
        j.category = category;
        j.budgetWei = budgetWei;
        j.deadline = deadline;
        j.client = msg.sender;
        j.freelancer = address(0);
        j.status = Status.Open;
        j.escrowWei = 0;
        j.chosenBidIndex = type(uint256).max;
        j.submitted = false;

        emit JobPosted(jobId, msg.sender, title, category, budgetWei, deadline);
    }

    function placeBid(
        uint256 jobId,
        uint256 amountWei,
        uint256 proposedTime
    ) external onlyFreelancer {
        Job storage j = jobs[jobId];
        require(j.id != 0, "Job not found");
        require(j.status == Status.Open, "Job not open");
        require(amountWei > 0 && amountWei <= j.budgetWei, "Invalid bid amount");
        require(users[msg.sender].reputation >= 50, "Reputation too low");

        bidsOf[jobId].push(Bid({
            jobId: jobId, freelancer: msg.sender,
            amountWei: amountWei, proposedTime: proposedTime, chosen: false
        }));

        emit BidPlaced(jobId, msg.sender, amountWei, proposedTime);
    }

    function getBidsCount(uint256 jobId) external view returns (uint256) {
        return bidsOf[jobId].length;
    }

    function getBid(uint256 jobId, uint256 index) external view returns (
        uint256 _jobId, address _freelancer, uint256 _amountWei, uint256 _proposedTime, bool _chosen
    ) {
        Bid storage b = bidsOf[jobId][index];
        return (b.jobId, b.freelancer, b.amountWei, b.proposedTime, b.chosen);
    }

    // -------- Hire & Escrow --------
    function hire(uint256 jobId, uint256 bidIndex) external payable onlyClient {
        Job storage j = jobs[jobId];
        require(j.id != 0, "Job not found");
        require(j.client == msg.sender, "Not job owner");
        require(j.status == Status.Open, "Job not open");

        Bid storage b = bidsOf[jobId][bidIndex];
        require(!b.chosen, "Already chosen");
        require(msg.value == b.amountWei, "Send exact bid amount");

        j.freelancer = b.freelancer;
        j.status = Status.InProgress;
        j.escrowWei += msg.value;
        j.chosenBidIndex = bidIndex;
        b.chosen = true;

        emit Hired(jobId, j.client, j.freelancer, msg.value);
    }

    // -------- Work submission / approval --------
    function submitWork(uint256 jobId) external onlyFreelancer {
        Job storage j = jobs[jobId];
        require(j.id != 0, "Job not found");
        require(j.freelancer == msg.sender, "Not hired");
        require(j.status == Status.InProgress, "Invalid status");

        j.status = Status.Submitted;
        j.submitted = true;

        emit WorkSubmitted(jobId, msg.sender);
    }

    function approveWork(uint256 jobId) external onlyClient {
        Job storage j = jobs[jobId];
        require(j.id != 0, "Job not found");
        require(j.client == msg.sender, "Not job owner");
        require(j.status == Status.Submitted, "Not submitted");

        (uint256 payWei, uint256 feeWei) = _splitPayout(j.escrowWei); // dynamic fee
        feePool += feeWei;
        j.escrowWei = 0;

        // reputation reward
        if (users[j.freelancer].role == Role.Freelancer) {
            users[j.freelancer].reputation += 10;
        }

        j.status = Status.Closed;
        _safeTransfer(j.freelancer, payWei);

        emit WorkApproved(jobId, msg.sender, payWei, feeWei);
    }

    // -------- Disputes --------
    function raiseDispute(uint256 jobId) external onlyClient {
        Job storage j = jobs[jobId];
        require(j.id != 0, "Job not found");
        require(j.client == msg.sender, "Not job owner");
        require(j.status == Status.InProgress || j.status == Status.Submitted, "Invalid status");

        j.status = Status.Disputed;
        emit JobDisputed(jobId, msg.sender);
    }

    function resolveDispute(uint256 jobId, bool payFreelancer) external onlyArbiter {
        Job storage j = jobs[jobId];
        require(j.id != 0, "Job not found");
        require(j.status == Status.Disputed, "Not disputed");

        uint256 transferWei;
        uint256 feeWei;

        if (payFreelancer) {
            (transferWei, feeWei) = _splitPayout(j.escrowWei);
            feePool += feeWei;
            _safeTransfer(j.freelancer, transferWei);
        } else {
            transferWei = j.escrowWei;
            _safeTransfer(j.client, transferWei);
            // penalty
            if (users[j.freelancer].reputation >= 20) {
                users[j.freelancer].reputation -= 20;
            } else {
                users[j.freelancer].reputation = 0;
            }
        }

        j.escrowWei = 0;
        j.status = Status.Resolved;

        emit DisputeResolved(jobId, payFreelancer, transferWei, feeWei);
    }

    // -------- Fees --------
    function withdrawFees(uint256 amountWei) external onlyArbiter {
        require(amountWei <= feePool, "Insufficient fees");
        feePool -= amountWei;
        _safeTransfer(arbiter, amountWei);
        emit FeesWithdrawn(arbiter, amountWei);
    }

    // -------- Views --------
    function getJob(uint256 jobId) external view returns (
        uint256 id, string memory title, string memory category, uint256 budgetWei,
        uint256 deadline, address client, address freelancer, Status status,
        uint256 escrowWei, uint256 chosenBidIndex, bool submitted
    ) {
        Job storage j = jobs[jobId];
        id = j.id;
        title = j.title;
        category = j.category;
        budgetWei = j.budgetWei;
        deadline = j.deadline;
        client = j.client;
        freelancer = j.freelancer;
        status = j.status;
        escrowWei = j.escrowWei;
        chosenBidIndex = j.chosenBidIndex;
        submitted = j.submitted;
    }

    // -------- Internal helpers --------
    function _splitPayout(uint256 escrow) internal pure returns (uint256 payWei, uint256 feeWei) {
        if (escrow < 1 ether) {
            feeWei = (escrow * 2) / 100;  // ~2%
        } else {
            feeWei = (escrow * 1) / 100;  // ~1%
        }
        payWei = escrow - feeWei;
    }

    function _safeTransfer(address to, uint256 amount) internal {
        (bool ok, ) = payable(to).call{value: amount}("");
        require(ok, "Transfer failed");
    }

    receive() external payable {}
}
