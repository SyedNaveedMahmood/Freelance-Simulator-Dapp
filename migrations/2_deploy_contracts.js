const FreelanceMarketplace = artifacts.require("FreelanceMarketplace");

module.exports = async function (deployer, network, accounts) {
  // The deployer (accounts[0]) becomes the Arbiter
  const arbiterName = "Arbiter";
  await deployer.deploy(FreelanceMarketplace, arbiterName);
};
