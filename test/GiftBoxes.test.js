import chai from "chai";
import hardhat from "hardhat";

const { expect } = chai;
const { ethers, network } = hardhat;

const DAY = 24 * 60 * 60;
const YEAR = 365 * DAY;
const UNIT = 10n ** 8n;
const big = (v) => ethers.BigNumber.from(v.toString());
const Z = ethers.constants.AddressZero;
const META = ethers.utils.id("box:1");

async function now() {
  return (await ethers.provider.getBlock("latest")).timestamp;
}
async function setTime(ts) {
  await network.provider.send("evm_setNextBlockTimestamp", [ts]);
  await network.provider.send("evm_mine");
}

describe("GiftBoxes", function () {
  let boxes, nvda, aapl, owner, alice, bob, carol, relayer, domain;

  beforeEach(async function () {
    [owner, alice, bob, carol, relayer] = await ethers.getSigners();
    const Token = await ethers.getContractFactory("MockStockToken");
    nvda = await Token.deploy("NVIDIA test", "NVDAc");
    aapl = await Token.deploy("Apple test", "AAPLc");
    await Promise.all([nvda.deployed(), aapl.deployed()]);
    const Boxes = await ethers.getContractFactory("GiftBoxes");
    boxes = await Boxes.deploy(owner.address, "https://example.test/api/gift-boxes/");
    await boxes.deployed();
    for (const t of [nvda, aapl]) {
      await t.mint(alice.address, big(10n * UNIT));
      await t.connect(alice).approve(boxes.address, ethers.constants.MaxUint256);
    }
    domain = { name: "Celebration Gift Boxes", version: "1", chainId: (await ethers.provider.getNetwork()).chainId, verifyingContract: boxes.address };
  });

  const claimSig = (signer, boxId, recipient) =>
    signer._signTypedData(domain, { Claim: [{ name: "boxId", type: "uint256" }, { name: "recipient", type: "address" }] }, { boxId, recipient });
  const openSig = (signer, boxId, to, deadline) =>
    signer._signTypedData(domain, { Open: [{ name: "boxId", type: "uint256" }, { name: "to", type: "address" }, { name: "deadline", type: "uint256" }] }, { boxId, to, deadline });

  async function wrapTo(to, days = 0, amounts = [UNIT, UNIT / 2n]) {
    const unlockAt = (await now()) + days * DAY;
    await boxes.connect(alice).wrap([nvda.address, aapl.address], amounts.map(big), to, Z, unlockAt, META);
    return { id: (await boxes.boxCount()).toNumber() - 1, unlockAt };
  }
  async function wrapLink(days = 0) {
    const key = ethers.Wallet.createRandom();
    const unlockAt = (await now()) + days * DAY;
    await boxes.connect(alice).wrap([nvda.address], [big(UNIT)], Z, key.address, unlockAt, META);
    return { id: (await boxes.boxCount()).toNumber() - 1, key, unlockAt };
  }

  describe("wrap", function () {
    it("takes the tokens and gives the box NFT to the wallet", async function () {
      const { id } = await wrapTo(bob.address, 3);
      expect(await boxes.ownerOf(id)).to.equal(bob.address);
      expect(await nvda.balanceOf(boxes.address)).to.equal(big(UNIT));
      const v = await boxes.getBox(id);
      expect(v.sender).to.equal(alice.address);
      expect(v.holder).to.equal(bob.address);
      expect(v.amounts.map(String)).to.deep.equal([String(UNIT), String(UNIT / 2n)]);
      expect((await boxes.boxesReceivedBy(bob.address, 0, 10)).map(Number)).to.deep.equal([id]);
      expect((await boxes.boxesSentBy(alice.address, 0, 10)).map(Number)).to.deep.equal([id]);
      expect(await boxes.receivedCount(bob.address)).to.equal(1);
      expect(await boxes.sentCount(alice.address)).to.equal(1);
      expect(await boxes.tokenURI(id)).to.equal(`https://example.test/api/gift-boxes/${id}`);
    });

    it("books what actually arrived for fee-on-transfer tokens", async function () {
      await nvda.setFeeBps(100);
      const { id } = await wrapTo(bob.address, 0, [UNIT, UNIT]);
      const v = await boxes.getBox(id);
      expect(v.amounts[0]).to.equal(big((UNIT * 99n) / 100n));
    });

    it("rejects bad inputs", async function () {
      const t = await now();
      await expect(boxes.connect(alice).wrap([], [], bob.address, Z, t, META)).to.be.revertedWithCustomError(boxes, "BadTokens");
      await expect(boxes.connect(alice).wrap([nvda.address, nvda.address], [1, 1], bob.address, Z, t, META)).to.be.revertedWithCustomError(boxes, "BadTokens");
      await expect(boxes.connect(alice).wrap([nvda.address], [1], Z, Z, t, META)).to.be.revertedWithCustomError(boxes, "BadRecipient");
      await expect(boxes.connect(alice).wrap([nvda.address], [1], bob.address, carol.address, t, META)).to.be.revertedWithCustomError(boxes, "BadRecipient");
      await expect(boxes.connect(alice).wrap([nvda.address], [0], bob.address, Z, t, META)).to.be.revertedWithCustomError(boxes, "ZeroAmount");
      await expect(boxes.connect(alice).wrap([bob.address], [1], bob.address, Z, t, META)).to.be.revertedWithCustomError(boxes, "BadTokens");
      await expect(boxes.connect(alice).wrap([nvda.address], [1], bob.address, Z, t + 367 * DAY, META)).to.be.revertedWithCustomError(boxes, "BadDate");
    });

    it("stops only new boxes while paused", async function () {
      const { id } = await wrapTo(bob.address);
      await boxes.connect(owner).setPaused(true);
      await expect(wrapTo(bob.address)).to.be.revertedWithCustomError(boxes, "IsPaused");
      await boxes.connect(bob).open(id, bob.address);
      expect(await nvda.balanceOf(bob.address)).to.equal(big(UNIT));
      await expect(boxes.connect(alice).setPaused(false)).to.be.revertedWithCustomError(boxes, "OwnableUnauthorizedAccount");
    });
  });

  describe("open", function () {
    it("pays the holder on the date and keeps the NFT as an opened keepsake", async function () {
      const { id, unlockAt } = await wrapTo(bob.address, 5);
      await expect(boxes.connect(bob).open(id, bob.address)).to.be.revertedWithCustomError(boxes, "TooEarly");
      await expect(boxes.connect(carol).open(id, carol.address)).to.be.revertedWithCustomError(boxes, "NotHolder");
      await setTime(unlockAt);
      await expect(boxes.connect(bob).open(id, bob.address)).to.emit(boxes, "BoxOpened").withArgs(id, bob.address, bob.address);
      expect(await nvda.balanceOf(bob.address)).to.equal(big(UNIT));
      expect(await aapl.balanceOf(bob.address)).to.equal(big(UNIT / 2n));
      expect(await boxes.ownerOf(id)).to.equal(bob.address);
      expect((await boxes.getBox(id)).opened).to.equal(true);
      await expect(boxes.connect(bob).open(id, bob.address)).to.be.revertedWithCustomError(boxes, "AlreadyDone");
    });

    it("cannot move an unopened box, but an opened one moves freely", async function () {
      const { id } = await wrapTo(bob.address);
      await expect(boxes.connect(bob).transferFrom(bob.address, carol.address, id)).to.be.revertedWithCustomError(boxes, "Soulbound");
      await boxes.connect(bob).open(id, bob.address);
      await boxes.connect(bob).transferFrom(bob.address, carol.address, id);
      expect(await boxes.ownerOf(id)).to.equal(carol.address);
      expect(await nvda.balanceOf(carol.address)).to.equal(0);
    });

    it("opens for an EOA holder through a relayer with the holder's signature", async function () {
      const { id } = await wrapTo(bob.address);
      const deadline = (await now()) + 600;
      const sig = await openSig(bob, id, bob.address, deadline);
      await expect(boxes.connect(relayer).openFor(id, bob.address, deadline, await openSig(carol, id, bob.address, deadline))).to.be.revertedWithCustomError(boxes, "BadSignature");
      // the relayer cannot send the tokens anywhere but where the holder signed
      await expect(boxes.connect(relayer).openFor(id, relayer.address, deadline, sig)).to.be.revertedWithCustomError(boxes, "BadSignature");
      await boxes.connect(relayer).openFor(id, bob.address, deadline, sig);
      expect(await nvda.balanceOf(bob.address)).to.equal(big(UNIT));
      expect(await nvda.balanceOf(relayer.address)).to.equal(0);
    });

    it("opens for a smart wallet holder (ERC-1271)", async function () {
      const Wallet = await ethers.getContractFactory("MockSmartWallet");
      const wallet = await Wallet.deploy(carol.address);
      await wallet.deployed();
      const { id } = await wrapTo(wallet.address);
      const deadline = (await now()) + 600;
      await expect(boxes.connect(relayer).openFor(id, wallet.address, deadline, await openSig(bob, id, wallet.address, deadline))).to.be.revertedWithCustomError(boxes, "BadSignature");
      await boxes.connect(relayer).openFor(id, wallet.address, deadline, await openSig(carol, id, wallet.address, deadline));
      expect(await nvda.balanceOf(wallet.address)).to.equal(big(UNIT));
    });

    it("refuses an expired open signature", async function () {
      const { id } = await wrapTo(bob.address);
      const deadline = (await now()) + 10;
      const sig = await openSig(bob, id, bob.address, deadline);
      await setTime(deadline + 1);
      await expect(boxes.connect(relayer).openFor(id, bob.address, deadline, sig)).to.be.revertedWithCustomError(boxes, "Expired");
    });
  });

  describe("claim link", function () {
    it("gives the box to the wallet the link key signed for, sent by anyone", async function () {
      const { id, key } = await wrapLink();
      await expect(boxes.ownerOf(id)).to.be.revertedWithCustomError(boxes, "ERC721NonexistentToken");
      const sig = await claimSig(key, id, bob.address);
      // A copy from the mempool cannot redirect the box.
      await expect(boxes.connect(relayer).claim(id, carol.address, sig)).to.be.revertedWithCustomError(boxes, "BadSignature");
      await expect(boxes.connect(relayer).claim(id, bob.address, sig)).to.emit(boxes, "BoxClaimed").withArgs(id, bob.address);
      expect(await boxes.ownerOf(id)).to.equal(bob.address);
      expect((await boxes.getBox(id)).claimKey).to.equal(Z);
      await expect(boxes.connect(relayer).claim(id, bob.address, sig)).to.be.revertedWithCustomError(boxes, "NotClaimable");
      await boxes.connect(bob).open(id, bob.address);
      expect(await nvda.balanceOf(bob.address)).to.equal(big(UNIT));
    });

    it("cannot be claimed on a box that went straight to a wallet", async function () {
      const { id } = await wrapTo(bob.address);
      const key = ethers.Wallet.createRandom();
      await expect(boxes.claim(id, carol.address, await claimSig(key, id, carol.address))).to.be.revertedWithCustomError(boxes, "NotClaimable");
    });
  });

  describe("reclaim", function () {
    it("lets the sender take back an unclaimed link box at any time", async function () {
      const { id, key } = await wrapLink(30);
      await expect(boxes.connect(bob).reclaim(id, bob.address)).to.be.revertedWithCustomError(boxes, "NotSender");
      const before = await nvda.balanceOf(alice.address);
      await boxes.connect(alice).reclaim(id, alice.address);
      expect(await nvda.balanceOf(alice.address)).to.equal(before.add(big(UNIT)));
      await expect(boxes.claim(id, bob.address, await claimSig(key, id, bob.address))).to.be.revertedWithCustomError(boxes, "NotClaimable");
    });

    it("lets the sender take back a given box only a year after its date, and burns it", async function () {
      const { id, unlockAt } = await wrapTo(bob.address, 2);
      await expect(boxes.connect(alice).reclaim(id, alice.address)).to.be.revertedWithCustomError(boxes, "TooEarly");
      await setTime(unlockAt + YEAR);
      await boxes.connect(alice).reclaim(id, alice.address);
      await expect(boxes.ownerOf(id)).to.be.revertedWithCustomError(boxes, "ERC721NonexistentToken");
      await expect(boxes.connect(bob).open(id, bob.address)).to.be.revertedWithCustomError(boxes, "NotHolder");
    });

    it("cannot take back an opened box", async function () {
      const { id, unlockAt } = await wrapTo(bob.address);
      await boxes.connect(bob).open(id, bob.address);
      await setTime(unlockAt + YEAR);
      await expect(boxes.connect(alice).reclaim(id, alice.address)).to.be.revertedWithCustomError(boxes, "AlreadyDone");
    });
  });

  it("keeps each box's tokens apart", async function () {
    const a = await wrapTo(bob.address);
    const b = await wrapTo(carol.address);
    await boxes.connect(bob).open(a.id, bob.address);
    expect(await nvda.balanceOf(boxes.address)).to.equal(big(UNIT));
    await boxes.connect(carol).open(b.id, carol.address);
    expect(await nvda.balanceOf(boxes.address)).to.equal(0);
  });
  describe("open to another wallet, EIP-7702 accounts, empty tokens", function () {
    it("lets the holder send the tokens to another wallet when the issuer blocks the holder", async function () {
      const { id } = await wrapTo(bob.address);
      await nvda.setBlocked(bob.address, true);
      await expect(boxes.connect(bob).open(id, Z)).to.be.revertedWithCustomError(boxes, "BadRecipient");
      await expect(boxes.connect(bob).open(id, boxes.address)).to.be.revertedWithCustomError(boxes, "BadRecipient");
      await expect(boxes.connect(bob).open(id, carol.address)).to.emit(boxes, "BoxOpened").withArgs(id, bob.address, carol.address);
      expect(await nvda.balanceOf(carol.address)).to.equal(big(UNIT));
      expect(await aapl.balanceOf(carol.address)).to.equal(big(UNIT / 2n));
      expect(await boxes.ownerOf(id)).to.equal(bob.address); // the keepsake stays with the holder
    });

    it("accepts the key's signature from an account that has code (EIP-7702)", async function () {
      const { id } = await wrapTo(bob.address);
      // give bob's address some code with no isValidSignature, like a 7702 delegation to a plain account
      await network.provider.send("hardhat_setCode", [bob.address, "0x6080604052600080fd"]);
      const deadline = (await now()) + 600;
      await boxes.connect(relayer).openFor(id, bob.address, deadline, await openSig(bob, id, bob.address, deadline));
      expect(await nvda.balanceOf(bob.address)).to.equal(big(UNIT));
      await network.provider.send("hardhat_setCode", [bob.address, "0x"]);
    });

    it("skips a token whose balance is gone and still pays the rest", async function () {
      const { id } = await wrapTo(bob.address);
      await nvda.burnFrom(boxes.address, big(UNIT));
      await boxes.connect(bob).open(id, bob.address);
      expect(await nvda.balanceOf(bob.address)).to.equal(0);
      expect(await aapl.balanceOf(bob.address)).to.equal(big(UNIT / 2n));
    });
  });
  describe("audit fixes", function () {
    it("treats a past date as now, so the sender still waits a full year to take a given box back", async function () {
      const t0 = await now();
      await boxes.connect(alice).wrap([nvda.address], [big(UNIT)], bob.address, Z, 1, META);
      const id = (await boxes.boxCount()).toNumber() - 1;
      const v = await boxes.getBox(id);
      expect(v.unlockAt.toNumber()).to.be.greaterThan(t0);
      await expect(boxes.connect(alice).reclaim(id, alice.address)).to.be.revertedWithCustomError(boxes, "TooEarly");
      await setTime(v.unlockAt.toNumber() + YEAR - 10);
      await expect(boxes.connect(alice).reclaim(id, alice.address)).to.be.revertedWithCustomError(boxes, "TooEarly");
      await setTime(v.unlockAt.toNumber() + YEAR);
      await boxes.connect(alice).reclaim(id, alice.address);
    });

    it("counts the year from the claim for a link box claimed after its date", async function () {
      const { id, key, unlockAt } = await wrapLink(2);
      await setTime(unlockAt + YEAR + DAY);
      await boxes.connect(relayer).claim(id, bob.address, await claimSig(key, id, bob.address));
      await expect(boxes.connect(alice).reclaim(id, alice.address)).to.be.revertedWithCustomError(boxes, "TooEarly");
      await boxes.connect(bob).open(id, bob.address);
      expect(await nvda.balanceOf(bob.address)).to.equal(big(UNIT));
    });

    it("pays the tokens that move when one token is held back, and the holder collects the rest later", async function () {
      const { id } = await wrapTo(bob.address);
      await nvda.setBlocked(boxes.address, true); // the issuer blocks the box contract for NVDA
      await expect(boxes.connect(bob).open(id, bob.address)).to.emit(boxes, "TokenHeld").withArgs(id, nvda.address, bob.address);
      expect(await aapl.balanceOf(bob.address)).to.equal(big(UNIT / 2n));
      expect(await nvda.balanceOf(bob.address)).to.equal(0);
      expect((await boxes.getBox(id)).paidMask).to.equal(2);
      // the keepsake cannot move while a token is still owed to the holder
      await expect(boxes.connect(bob).transferFrom(bob.address, carol.address, id)).to.be.revertedWithCustomError(boxes, "Soulbound");
      await expect(boxes.connect(alice).collect(id, alice.address)).to.be.revertedWithCustomError(boxes, "NotHolder");
      await expect(boxes.connect(alice).reclaim(id, alice.address)).to.be.revertedWithCustomError(boxes, "AlreadyDone");
      await nvda.setBlocked(boxes.address, false);
      await boxes.connect(bob).collect(id, carol.address);
      expect(await nvda.balanceOf(carol.address)).to.equal(big(UNIT));
      await expect(boxes.connect(bob).collect(id, bob.address)).to.be.revertedWithCustomError(boxes, "NothingToCollect");
      await boxes.connect(bob).transferFrom(bob.address, carol.address, id);
    });

    it("lets the holder hand an unwanted box back to the sender", async function () {
      const { id } = await wrapTo(bob.address, 30);
      await expect(boxes.connect(carol).handBack(id)).to.be.revertedWithCustomError(boxes, "NotHolder");
      const before = await nvda.balanceOf(alice.address);
      await expect(boxes.connect(bob).handBack(id)).to.emit(boxes, "BoxHandedBack").withArgs(id, bob.address);
      expect(await nvda.balanceOf(alice.address)).to.equal(before.add(big(UNIT)));
      await expect(boxes.ownerOf(id)).to.be.revertedWithCustomError(boxes, "ERC721NonexistentToken");
      expect((await boxes.getBox(id)).reclaimed).to.equal(true);
    });

    it("refuses the box contract itself as a token and reads lists in pages", async function () {
      await expect(boxes.connect(alice).wrap([boxes.address], [1], bob.address, Z, 0, META)).to.be.revertedWithCustomError(boxes, "BadTokens");
      for (let i = 0; i < 3; i++) await wrapTo(bob.address);
      expect((await boxes.boxesReceivedBy(bob.address, 1, 10)).map(Number)).to.deep.equal([1, 2]);
      expect((await boxes.boxesReceivedBy(bob.address, 0, 2)).map(Number)).to.deep.equal([0, 1]);
      expect((await boxes.boxesReceivedBy(bob.address, 5, 2)).length).to.equal(0);
    });
  });

  describe("audit fixes, round 2", function () {
    let bad;
    beforeEach(async function () {
      const Hostile = await ethers.getContractFactory("MockHostileToken");
      bad = await Hostile.deploy();
      await bad.deployed();
      await bad.mint(alice.address, 1000);
      await bad.connect(alice).approve(boxes.address, 1000);
    });
    async function wrapWithBad(to, first = true) {
      const unlockAt = await now();
      const list = first ? [bad.address, nvda.address] : [nvda.address, bad.address];
      const amts = first ? [big(10), big(UNIT)] : [big(UNIT), big(10)];
      await boxes.connect(alice).wrap(list, amts, to, Z, unlockAt, META);
      return (await boxes.boxCount()).toNumber() - 1;
    }

    it("pays the other tokens when one token's balanceOf reverts, and hand back and reclaim still work", async function () {
      const id = await wrapWithBad(bob.address);
      await bad.setMode(1);
      await expect(boxes.connect(bob).open(id, bob.address)).to.emit(boxes, "TokenHeld").withArgs(id, bad.address, bob.address);
      expect(await nvda.balanceOf(bob.address)).to.equal(big(UNIT));
      await bad.setMode(0);
      const id2 = await wrapWithBad(bob.address);
      await bad.setMode(1);
      await expect(boxes.connect(bob).handBack(id2)).to.emit(boxes, "BoxHandedBack");
    });

    it("caps the gas a token can burn, so gas-burning tokens cannot starve the others", async function () {
      for (const m of [2, 3]) {
        const id = await wrapWithBad(bob.address);
        await bad.setMode(m);
        const before = await nvda.balanceOf(bob.address);
        await boxes.connect(bob).open(id, bob.address, { gasLimit: 3_000_000 });
        expect((await nvda.balanceOf(bob.address)).sub(before)).to.equal(big(UNIT));
        await bad.setMode(0);
      }
    });

    it("refuses a call with too little gas instead of holding a working token", async function () {
      const id = await wrapWithBad(bob.address, false);
      await expect(boxes.connect(bob).open(id, bob.address, { gasLimit: 400_000 })).to.be.reverted;
      expect((await boxes.getBox(id)).opened).to.equal(false);
    });

    it("pays a short balance in part and keeps the rest booked", async function () {
      const { id } = await wrapTo(bob.address, 0, [UNIT, UNIT / 2n]);
      await nvda.burnFrom(boxes.address, UNIT / 4n);
      await boxes.connect(bob).open(id, bob.address);
      expect(await nvda.balanceOf(bob.address)).to.equal(big((UNIT * 3n) / 4n));
      await expect(boxes.connect(bob).transferFrom(bob.address, carol.address, id)).to.be.revertedWithCustomError(boxes, "Soulbound");
      await nvda.mint(boxes.address, big(UNIT / 4n));
      await boxes.connect(bob).collect(id, bob.address);
      expect(await nvda.balanceOf(bob.address)).to.equal(big(UNIT));
      await boxes.connect(bob).transferFrom(bob.address, carol.address, id);
    });

    it("keeps the box soulbound while a token callback runs and the transfer then fails", async function () {
      const id = await wrapWithBad(bob.address, false);
      await boxes.connect(bob).setApprovalForAll(bad.address, true);
      await bad.setHook(boxes.address, boxes.interface.encodeFunctionData("transferFrom", [bob.address, carol.address, id]));
      await bad.setMode(4);
      await boxes.connect(bob).open(id, bob.address);
      expect(await boxes.ownerOf(id)).to.equal(bob.address);
    });

    it("lets the holder give up a token that never pays, so the keepsake moves again", async function () {
      const id = await wrapWithBad(bob.address, false);
      await bad.setMode(1);
      await boxes.connect(bob).open(id, bob.address);
      await expect(boxes.connect(bob).transferFrom(bob.address, carol.address, id)).to.be.revertedWithCustomError(boxes, "Soulbound");
      await expect(boxes.connect(carol).waive(id, 1)).to.be.revertedWithCustomError(boxes, "NotHolder");
      await expect(boxes.connect(bob).waive(id, 0)).to.be.revertedWithCustomError(boxes, "NothingToCollect");
      await expect(boxes.connect(bob).waive(id, 1)).to.emit(boxes, "TokenWaived").withArgs(id, bad.address);
      await boxes.connect(bob).transferFrom(bob.address, carol.address, id);
    });

    it("refuses an NFT wrapped as a token, so its id cannot pay out another box's NFT", async function () {
      const Kitty = await ethers.getContractFactory("MockKitty");
      const kitty = await Kitty.deploy();
      await kitty.deployed();
      await kitty.mint(alice.address, 5);
      await expect(boxes.connect(alice).wrap([kitty.address], [5], bob.address, Z, 0, META)).to.be.reverted;
    });

    it("cannot renounce ownership", async function () {
      await expect(boxes.connect(owner).renounceOwnership()).to.be.revertedWithCustomError(boxes, "NoRenounce");
    });
  });
});
