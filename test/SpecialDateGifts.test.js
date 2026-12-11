import chai from "chai";
import hardhat from "hardhat";

const { expect } = chai;
const { ethers, network } = hardhat;

const DAY = 24 * 60 * 60;
const YEAR = 365 * DAY;
const UNIT = 10n ** 8n; // 8 decimals like Coinbase stock tokens
const big = (v) => ethers.BigNumber.from(v.toString());
const Z = ethers.constants.AddressZero;
const H0 = ethers.constants.HashZero;
const META = ethers.utils.id("wishlist:1");

async function now() {
  return (await ethers.provider.getBlock("latest")).timestamp;
}
async function setTime(ts) {
  await network.provider.send("evm_setNextBlockTimestamp", [ts]);
  await network.provider.send("evm_mine");
}
async function midnightIn(days) {
  const t = await now();
  return Math.floor(t / DAY) * DAY + days * DAY;
}

describe("SpecialDateGifts", function () {
  let gifts, nvda, aapl, other, alice, bob, carol, dave, treasury;
  const GOAL = big(UNIT); // 1 share

  beforeEach(async function () {
    [, alice, bob, carol, dave, treasury] = await ethers.getSigners();
    const Token = await ethers.getContractFactory("MockStockToken");
    nvda = await Token.deploy("NVIDIA test", "NVDAc");
    aapl = await Token.deploy("Apple test", "AAPLc");
    other = await Token.deploy("Not listed", "XYZc");
    await Promise.all([nvda.deployed(), aapl.deployed(), other.deployed()]);
    const Gifts = await ethers.getContractFactory("SpecialDateGifts");
    gifts = await Gifts.deploy(treasury.address);
    await gifts.deployed();
    for (const t of [nvda, aapl, other]) {
      for (const s of [bob, carol, dave]) {
        await t.mint(s.address, big(10n * UNIT));
        await t.connect(s).approve(gifts.address, ethers.constants.MaxUint256);
      }
    }
  });

  async function open(days = 30, who = alice, tokens = [nvda, aapl], goals) {
    const unlockAt = await midnightIn(days);
    await gifts.connect(who).createGift(tokens.map((t) => t.address), goals || tokens.map(() => GOAL), unlockAt, META);
    return { id: (await gifts.giftCount()).toNumber() - 1, unlockAt };
  }

  describe("createGift", function () {
    it("opens a basket pool for the caller at a UTC midnight", async function () {
      const unlockAt = await midnightIn(10);
      await expect(gifts.connect(alice).createGift([nvda.address, aapl.address], [GOAL, 500], unlockAt, META))
        .to.emit(gifts, "GiftCreated")
        .withArgs(0, alice.address, unlockAt, [nvda.address, aapl.address], [GOAL, 500], META);
      const g = await gifts.getGift(0);
      expect(g.recipient).to.equal(alice.address);
      expect(g.tokens).to.deep.equal([nvda.address, aapl.address]);
      expect(g.goals[1]).to.equal(500);
      const [found, id] = await gifts.openGiftOf(alice.address);
      expect(found).to.equal(true);
      expect(id).to.equal(0);
    });

    it("rejects bad token lists and bad times", async function () {
      const ok = await midnightIn(10);
      const c = gifts.connect(alice);
      await expect(c.createGift([], [], ok, META)).to.be.revertedWithCustomError(gifts, "BadTokenList");
      await expect(c.createGift([nvda.address], [], ok, META)).to.be.revertedWithCustomError(gifts, "BadTokenList");
      await expect(c.createGift([nvda.address], [0], ok, META)).to.be.revertedWithCustomError(gifts, "BadTokenList");
      await expect(c.createGift([nvda.address, nvda.address], [1, 1], ok, META)).to.be.revertedWithCustomError(gifts, "BadTokenList");
      await expect(c.createGift([ethers.constants.AddressZero], [1], ok, META)).to.be.revertedWithCustomError(gifts, "BadTokenList");
      await expect(c.createGift([gifts.address], [1], ok, META)).to.be.revertedWithCustomError(gifts, "BadTokenList");
      const nine = Array.from({ length: 9 }, (_, i) => ethers.utils.getAddress("0x" + (i + 1).toString(16).padStart(40, "0")));
      await expect(c.createGift(nine, nine.map(() => 1), ok, META)).to.be.revertedWithCustomError(gifts, "BadTokenList");
      await expect(c.createGift([nvda.address], [1], ok + 1, META)).to.be.revertedWithCustomError(gifts, "BadUnlockTime");
      await expect(c.createGift([nvda.address], [1], await midnightIn(0), META)).to.be.revertedWithCustomError(gifts, "BadUnlockTime");
      await expect(c.createGift([nvda.address], [1], await midnightIn(368), META)).to.be.revertedWithCustomError(gifts, "BadUnlockTime");
    });

    it("allows one open pool per person until it is closed or unlocked", async function () {
      const { id } = await open(10);
      await expect(gifts.connect(alice).createGift([nvda.address], [1], await midnightIn(20), META))
        .to.be.revertedWithCustomError(gifts, "AlreadyHasOpenGift")
        .withArgs(id);
      await gifts.connect(alice).close(id);
      await open(20);
      await open(20, bob);
    });

    it("frees the slot at the unlock, even with dust or a frozen token left to claim", async function () {
      const a = await open(5);
      await setTime(a.unlockAt);
      expect((await gifts.openGiftOf(alice.address))[0]).to.equal(false);
      const b = await open(10);
      await gifts.connect(bob).contribute(b.id, nvda.address, 100, Z, H0, 0);
      await gifts.connect(dave).contribute(b.id, aapl.address, 1, Z, H0, 0); // dust from a stranger
      await setTime(b.unlockAt);
      expect((await gifts.openGiftOf(alice.address))[0]).to.equal(false);
      await aapl.setBlocked(gifts.address, true);
      await gifts.connect(alice).claim(b.id, [nvda.address], alice.address);
      const c = await open(300);
      expect((await gifts.openGiftOf(alice.address))[1]).to.equal(c.id);
      await aapl.setBlocked(gifts.address, false);
      await gifts.connect(alice).claim(b.id, [aapl.address], alice.address); // the old pool still pays out by id
      expect(await aapl.balanceOf(alice.address)).to.be.gte(1);
    });
  });

  describe("contribute", function () {
    it("takes any listed token up to its goal and counts what arrives", async function () {
      const { id } = await open(30, alice, [nvda, aapl], [1000, 300]);
      await expect(gifts.connect(bob).contribute(id, nvda.address, 600, Z, H0, 0)).to.emit(gifts, "Contributed").withArgs(id, bob.address, nvda.address, 600, bob.address, H0);
      await gifts.connect(carol).contribute(id, nvda.address, 400, Z, H0, 0);
      await expect(gifts.connect(dave).contribute(id, nvda.address, 1, Z, H0, 0)).to.be.revertedWithCustomError(gifts, "OverGoal");
      // a friend who sends more than is left fills the rest and pays only that
      const bal = await aapl.balanceOf(dave.address);
      await expect(gifts.connect(dave).contribute(id, aapl.address, 500, Z, H0, 0)).to.emit(gifts, "Contributed").withArgs(id, dave.address, aapl.address, 300, dave.address, H0);
      expect(bal.sub(await aapl.balanceOf(dave.address))).to.equal(300);
      await expect(gifts.connect(dave).contribute(id, aapl.address, 1, Z, H0, 0)).to.be.revertedWithCustomError(gifts, "OverGoal");
      await expect(gifts.connect(dave).contribute(id, other.address, 1, Z, H0, 0))
        .to.be.revertedWithCustomError(gifts, "TokenNotInGift")
        .withArgs(other.address);
      const g = await gifts.getGift(id);
      expect(g.totals.map(Number)).to.deep.equal([1000, 300]);
      expect(await gifts.contributionOf(id, nvda.address, bob.address)).to.equal(600);
    });

    it("counts only what arrives when the token takes a cut", async function () {
      const { id } = await open();
      await nvda.setFeeBps(100);
      await gifts.connect(bob).contribute(id, nvda.address, 10000, Z, H0, 0);
      expect(await gifts.contributionOf(id, nvda.address, bob.address)).to.equal(9900);
      expect((await gifts.getGift(id)).totals[0]).to.equal(9900);
      expect(await nvda.balanceOf(gifts.address)).to.equal(9900);
    });

    it("rejects zero, unknown, closed and late pools", async function () {
      const { id, unlockAt } = await open();
      await expect(gifts.connect(bob).contribute(id, nvda.address, 0, Z, H0, 0)).to.be.revertedWithCustomError(gifts, "ZeroAmount");
      await expect(gifts.connect(bob).contribute(99, nvda.address, 1, Z, H0, 0)).to.be.revertedWithCustomError(gifts, "UnknownGift");
      const second = await open(40, bob);
      await gifts.connect(bob).close(second.id);
      await expect(gifts.connect(carol).contribute(second.id, nvda.address, 1, Z, H0, 0)).to.be.revertedWithCustomError(gifts, "GiftNotOpen");
      await setTime(unlockAt);
      await expect(gifts.connect(bob).contribute(id, nvda.address, 1, Z, H0, 0)).to.be.revertedWithCustomError(gifts, "TooLate");
    });

    it("blocks re-entry from a hostile token", async function () {
      const { id } = await open();
      await nvda.setReenter(gifts.address, 1, id);
      await expect(gifts.connect(bob).contribute(id, nvda.address, 1000, Z, H0, 0)).to.be.reverted;
      expect(await nvda.balanceOf(gifts.address)).to.equal(0);
    });
  });

  describe("notes and parts paid by someone else", function () {
    it("logs a note hash and credits the part to the friend a router paid for", async function () {
      const { id } = await open(5);
      const salt = ethers.utils.hexlify(ethers.utils.randomBytes(32));
      const note = ethers.utils.solidityKeccak256(["bytes32", "string"], [salt, "Happy birthday, Alice!"]);
      // dave acts as a swap router or an agent that pays for carol
      await expect(gifts.connect(dave).contribute(id, nvda.address, 4000, carol.address, note, 0))
        .to.emit(gifts, "Contributed")
        .withArgs(id, carol.address, nvda.address, 4000, dave.address, note);
      expect(await gifts.contributionOf(id, nvda.address, carol.address)).to.equal(4000);
      expect(await gifts.contributionOf(id, nvda.address, dave.address)).to.equal(0);
      await expect(gifts.connect(dave).contribute(id, nvda.address, 1, gifts.address, H0, 0)).to.be.revertedWithCustomError(gifts, "BadReceiver");
      // the refund belongs to carol, not to the payer
      await gifts.connect(alice).close(id);
      await expect(gifts.connect(dave).withdraw(id, [nvda.address], dave.address)).to.be.revertedWithCustomError(gifts, "NothingToWithdraw");
      const before = await nvda.balanceOf(carol.address);
      await gifts.connect(carol).withdraw(id, [nvda.address], carol.address);
      expect(await nvda.balanceOf(carol.address)).to.equal(before.add(4000));
    });
  });

  describe("withdraw", function () {
    it("keeps parts in the open pool, so a goal filler cannot leave before the unlock", async function () {
      const { id, unlockAt } = await open(5);
      await gifts.connect(bob).contribute(id, nvda.address, 5000, Z, H0, 0);
      const w = () => gifts.connect(bob).withdraw(id, [nvda.address], bob.address);
      await expect(w()).to.be.revertedWithCustomError(gifts, "CannotWithdrawYet");
      await setTime(unlockAt);
      await expect(w()).to.be.revertedWithCustomError(gifts, "CannotWithdrawYet");
      await setTime(unlockAt + YEAR - 10);
      await expect(w()).to.be.revertedWithCustomError(gifts, "CannotWithdrawYet");
      await setTime(unlockAt + YEAR);
      await expect(gifts.connect(bob).withdraw(id, [nvda.address], carol.address))
        .to.emit(gifts, "Withdrawn")
        .withArgs(id, bob.address, nvda.address, carol.address, 5000);
      expect(await nvda.balanceOf(gifts.address)).to.equal(0);
    });

    it("opens after the person closes the pool, for every token, to any address", async function () {
      const { id } = await open(5);
      await gifts.connect(bob).contribute(id, nvda.address, 5000, Z, H0, 0);
      await gifts.connect(bob).contribute(id, aapl.address, 2000, Z, H0, 0);
      await gifts.connect(carol).contribute(id, nvda.address, 7000, Z, H0, 0);
      await expect(gifts.connect(bob).close(id)).to.be.revertedWithCustomError(gifts, "NotRecipient");
      await expect(gifts.connect(alice).close(id)).to.emit(gifts, "Closed").withArgs(id);
      const both = [nvda.address, aapl.address];
      await expect(gifts.connect(bob).withdraw(id, both, ethers.constants.AddressZero)).to.be.revertedWithCustomError(gifts, "BadReceiver");
      await expect(gifts.connect(bob).withdraw(id, both, gifts.address)).to.be.revertedWithCustomError(gifts, "BadReceiver");
      await expect(gifts.connect(bob).withdraw(id, [], bob.address)).to.be.revertedWithCustomError(gifts, "NothingToWithdraw");
      await expect(gifts.connect(bob).withdraw(id, [other.address], bob.address)).to.be.revertedWithCustomError(gifts, "TokenNotInGift");
      const n0 = await nvda.balanceOf(dave.address);
      const a0 = await aapl.balanceOf(dave.address);
      await gifts.connect(bob).withdraw(id, both, dave.address);
      expect(await nvda.balanceOf(dave.address)).to.equal(n0.add(5000));
      expect(await aapl.balanceOf(dave.address)).to.equal(a0.add(2000));
      await expect(gifts.connect(bob).withdraw(id, [nvda.address], bob.address)).to.be.revertedWithCustomError(gifts, "NothingToWithdraw");
      await gifts.connect(carol).withdraw(id, [nvda.address], carol.address);
      expect(await nvda.balanceOf(gifts.address)).to.equal(0);
      expect(await aapl.balanceOf(gifts.address)).to.equal(0);
      await expect(gifts.connect(alice).claim(id, [nvda.address], alice.address)).to.be.revertedWithCustomError(gifts, "GiftNotOpen");
      await expect(gifts.connect(alice).close(id)).to.be.revertedWithCustomError(gifts, "GiftNotOpen");
    });

    it("blocks re-entry on withdraw", async function () {
      const { id } = await open();
      await gifts.connect(bob).contribute(id, nvda.address, 5000, Z, H0, 0);
      await gifts.connect(alice).close(id);
      await nvda.setReenter(gifts.address, 2, id);
      await expect(gifts.connect(bob).withdraw(id, [nvda.address], bob.address)).to.be.reverted;
      expect(await gifts.contributionOf(id, nvda.address, bob.address)).to.equal(5000);
    });
  });

  describe("claim", function () {
    it("pays every listed token to the person on the birthday, to any address they pick", async function () {
      const { id, unlockAt } = await open(5);
      await gifts.connect(bob).contribute(id, nvda.address, 5000, Z, H0, 0);
      await gifts.connect(carol).contribute(id, nvda.address, 7000, Z, H0, 0);
      await gifts.connect(carol).contribute(id, aapl.address, 3000, Z, H0, 0);
      const both = [nvda.address, aapl.address];
      await expect(gifts.connect(alice).claim(id, both, alice.address)).to.be.revertedWithCustomError(gifts, "TooEarly");
      await setTime(unlockAt);
      await expect(gifts.connect(bob).claim(id, both, bob.address)).to.be.revertedWithCustomError(gifts, "NotRecipient");
      await expect(gifts.connect(alice).claim(id, both, ethers.constants.AddressZero)).to.be.revertedWithCustomError(gifts, "BadReceiver");
      await expect(gifts.connect(alice).claim(id, [], alice.address)).to.be.revertedWithCustomError(gifts, "ZeroAmount");
      await expect(gifts.connect(alice).claim(id, [other.address], alice.address)).to.be.revertedWithCustomError(gifts, "TokenNotInGift");
      const tx = gifts.connect(alice).claim(id, both, dave.address);
      await expect(tx).to.emit(gifts, "Claimed").withArgs(id, nvda.address, dave.address, 11700, 300);
      expect(await nvda.balanceOf(gifts.address)).to.equal(0);
      expect(await aapl.balanceOf(gifts.address)).to.equal(0);
      expect(await aapl.balanceOf(dave.address)).to.equal(big(10n * UNIT).add(2925));
      await expect(gifts.connect(alice).claim(id, [nvda.address], alice.address))
        .to.be.revertedWithCustomError(gifts, "AlreadyClaimed")
        .withArgs(nvda.address);
      await open(300);
    });

    it("claims one token at a time, so a token that will not move does not hold the rest", async function () {
      const { id, unlockAt } = await open(5);
      await gifts.connect(bob).contribute(id, nvda.address, 5000, Z, H0, 0);
      await gifts.connect(bob).contribute(id, aapl.address, 2000, Z, H0, 0);
      await setTime(unlockAt);
      await nvda.setBlocked(gifts.address, true); // the issuer freezes this token for the contract
      await expect(gifts.connect(alice).claim(id, [nvda.address, aapl.address], alice.address)).to.be.reverted;
      await gifts.connect(alice).claim(id, [aapl.address], alice.address);
      expect(await aapl.balanceOf(alice.address)).to.equal(1950);
      await nvda.setBlocked(gifts.address, false);
      await gifts.connect(alice).claim(id, [nvda.address], alice.address);
      expect(await nvda.balanceOf(alice.address)).to.equal(4875);
    });

    it("refuses a token with nothing in it", async function () {
      const { id, unlockAt } = await open(5);
      await gifts.connect(bob).contribute(id, nvda.address, 5000, Z, H0, 0);
      await setTime(unlockAt);
      await expect(gifts.connect(alice).claim(id, [aapl.address], alice.address)).to.be.revertedWithCustomError(gifts, "ZeroAmount");
    });

    it("ends the claim window when the refund window opens; unclaimed tokens go back", async function () {
      const { id, unlockAt } = await open(5);
      await gifts.connect(bob).contribute(id, nvda.address, 5000, Z, H0, 0);
      await gifts.connect(carol).contribute(id, aapl.address, 7000, Z, H0, 0);
      await setTime(unlockAt + DAY);
      await gifts.connect(alice).claim(id, [nvda.address], alice.address);
      await setTime(unlockAt + YEAR);
      await expect(gifts.connect(alice).claim(id, [aapl.address], alice.address)).to.be.revertedWithCustomError(gifts, "ClaimWindowOver");
      await expect(gifts.connect(bob).withdraw(id, [nvda.address], bob.address))
        .to.be.revertedWithCustomError(gifts, "AlreadyClaimed")
        .withArgs(nvda.address);
      await gifts.connect(carol).withdraw(id, [aapl.address], carol.address);
      expect(await aapl.balanceOf(gifts.address)).to.equal(0);
    });

    it("when the token policy blocks the person or a friend, they pick another address", async function () {
      const { id, unlockAt } = await open(5);
      await gifts.connect(bob).contribute(id, nvda.address, 5000, Z, H0, 0);
      await nvda.setBlocked(alice.address, true);
      await setTime(unlockAt);
      await expect(gifts.connect(alice).claim(id, [nvda.address], alice.address)).to.be.reverted;
      await gifts.connect(alice).claim(id, [nvda.address], dave.address);
      expect(await nvda.balanceOf(gifts.address)).to.equal(0);

      const b = await open(40, carol);
      await gifts.connect(bob).contribute(b.id, aapl.address, 100, Z, H0, 0);
      await gifts.connect(carol).close(b.id);
      await aapl.setBlocked(bob.address, true);
      await expect(gifts.connect(bob).withdraw(b.id, [aapl.address], bob.address)).to.be.reverted;
      await gifts.connect(bob).withdraw(b.id, [aapl.address], dave.address);
    });

    it("keeps pools in the same token apart", async function () {
      const a = await open(5);
      const b = await open(9, bob);
      await gifts.connect(carol).contribute(a.id, nvda.address, 3000, Z, H0, 0);
      await gifts.connect(dave).contribute(b.id, nvda.address, 4000, Z, H0, 0);
      await gifts.connect(carol).contribute(b.id, nvda.address, 1000, Z, H0, 0);
      await setTime(a.unlockAt);
      await gifts.connect(alice).claim(a.id, [nvda.address], alice.address);
      expect(await nvda.balanceOf(alice.address)).to.equal(2925);
      expect(await nvda.balanceOf(gifts.address)).to.equal(5000);
      await gifts.connect(bob).close(b.id);
      await gifts.connect(carol).withdraw(b.id, [nvda.address], carol.address);
      expect((await gifts.getGift(b.id)).totals[0]).to.equal(4000);
      expect(await nvda.balanceOf(gifts.address)).to.equal(4000);
    });

    it("blocks re-entry on claim", async function () {
      const { id, unlockAt } = await open(5);
      await gifts.connect(bob).contribute(id, nvda.address, 5000, Z, H0, 0);
      await setTime(unlockAt);
      await nvda.setReenter(gifts.address, 3, id);
      await expect(gifts.connect(alice).claim(id, [nvda.address], alice.address)).to.be.reverted;
      expect((await gifts.getGift(id)).totals[0]).to.equal(5000);
    });
  });
  describe("pause of new money", function () {
    it("lets only the owner pause; new pools and parts stop, claim, withdraw and close stay open", async function () {
      const { id, unlockAt } = await open(5);
      await gifts.connect(bob).contribute(id, nvda.address, 5000, Z, H0, 0);
      await expect(gifts.connect(alice).pause()).to.be.reverted;
      await gifts.pause();
      expect(await gifts.paused()).to.equal(true);
      await expect(gifts.connect(bob).contribute(id, nvda.address, 1, Z, H0, 0)).to.be.revertedWithCustomError(gifts, "EnforcedPause");
      await expect(gifts.connect(carol).createGift([nvda.address], [GOAL], await midnightIn(40), META)).to.be.revertedWithCustomError(gifts, "EnforcedPause");
      await setTime(unlockAt);
      await expect(gifts.connect(alice).claim(id, [nvda.address], alice.address)).to.emit(gifts, "Claimed");
      const b = await (async () => { await gifts.unpause(); return open(50, carol); })();
      await gifts.connect(bob).contribute(b.id, nvda.address, 100, Z, H0, 0);
      await gifts.pause();
      await gifts.connect(carol).close(b.id);
      await gifts.connect(bob).withdraw(b.id, [nvda.address], bob.address);
      expect(await nvda.balanceOf(gifts.address)).to.equal(0);
    });

    it("cannot renounce while paused, and after renouncing nobody can pause", async function () {
      await gifts.pause();
      await expect(gifts.renounceOwnership()).to.be.revertedWithCustomError(gifts, "CannotRenounceWhilePaused");
      await gifts.unpause();
      await gifts.renounceOwnership();
      expect(await gifts.owner()).to.equal(Z);
      await expect(gifts.pause()).to.be.reverted;
      await open(5);
    });

    it("hands the owner role over in two steps", async function () {
      await gifts.transferOwnership(alice.address);
      expect(await gifts.pendingOwner()).to.equal(alice.address);
      await expect(gifts.connect(alice).pause()).to.be.reverted;
      await gifts.connect(alice).acceptOwnership();
      await gifts.connect(alice).pause();
      expect(await gifts.paused()).to.equal(true);
    });
  });

  describe("minReceived", function () {
    it("reverts when the pool would credit less than the friend asked for", async function () {
      const { id } = await open(5);
      await gifts.connect(bob).contribute(id, nvda.address, 9000, Z, H0, 0); // room left: 1e8 - 9000
      const room = GOAL.sub(9000);
      await expect(gifts.connect(carol).contribute(id, nvda.address, room.add(500), Z, H0, room.add(500))).to.be.revertedWithCustomError(gifts, "TooLittleReceived");
      await gifts.connect(carol).contribute(id, nvda.address, room.add(500), Z, H0, room);
      expect((await gifts.getGift(id)).totals[0]).to.equal(GOAL);
    });

    it("protects a friend from a token fee that is higher than expected", async function () {
      const { id } = await open(5);
      await nvda.setFeeBps(1000);
      await expect(gifts.connect(bob).contribute(id, nvda.address, 10000, Z, H0, 10000)).to.be.revertedWithCustomError(gifts, "TooLittleReceived");
      await gifts.connect(bob).contribute(id, nvda.address, 10000, Z, H0, 9000);
      expect(await gifts.contributionOf(id, nvda.address, bob.address)).to.equal(9000);
    });
  });

  describe("claim fee and guards", function () {
    it("sends 2.5% of a claim to the treasury and nothing on a refund", async function () {
      const a = await open(5, alice, [nvda]);
      await gifts.connect(bob).contribute(a.id, nvda.address, 8000, Z, H0, 0);
      await setTime(a.unlockAt);
      const t0 = await nvda.balanceOf(treasury.address);
      await gifts.connect(alice).claim(a.id, [nvda.address], alice.address);
      expect((await nvda.balanceOf(treasury.address)).sub(t0)).to.equal(200);
      expect(await nvda.balanceOf(alice.address)).to.equal(7800);
      const b = await open(5, carol, [nvda]);
      await gifts.connect(bob).contribute(b.id, nvda.address, 8000, Z, H0, 0);
      await gifts.connect(carol).close(b.id);
      const t1 = await nvda.balanceOf(treasury.address);
      await gifts.connect(bob).withdraw(b.id, [nvda.address], bob.address);
      expect(await nvda.balanceOf(treasury.address)).to.equal(t1);
    });

    it("lets only the owner change the treasury, and never to zero", async function () {
      await expect(gifts.connect(bob).setTreasury(bob.address)).to.be.reverted;
      await expect(gifts.setTreasury(ethers.constants.AddressZero)).to.be.revertedWithCustomError(gifts, "BadTreasury");
      await gifts.setTreasury(dave.address);
      expect(await gifts.treasury()).to.equal(dave.address);
      const Gifts = await ethers.getContractFactory("SpecialDateGifts");
      await expect(Gifts.deploy(ethers.constants.AddressZero)).to.be.reverted;
    });

    it("refuses a token address with no code and an owner transfer while paused", async function () {
      const unlockAt = await midnightIn(5);
      await expect(gifts.connect(alice).createGift([bob.address], [1000], unlockAt, H0)).to.be.revertedWithCustomError(gifts, "BadTokenList");
      await gifts.pause();
      await expect(gifts.transferOwnership(bob.address)).to.be.revertedWithCustomError(gifts, "CannotTransferWhilePaused");
      await gifts.unpause();
      await gifts.transferOwnership(bob.address);
    });
  });

  describe("fee guard rails and short claims", function () {
    it("never lets a treasury that the token rejects stop a claim: the person keeps the fee", async function () {
      const a = await open(5, alice, [nvda]);
      await gifts.connect(bob).contribute(a.id, nvda.address, 8000, Z, H0, 0);
      await setTime(a.unlockAt);
      await nvda.setBlocked(treasury.address, true);
      await expect(gifts.connect(alice).claim(a.id, [nvda.address], alice.address)).to.emit(gifts, "Claimed").withArgs(a.id, nvda.address, alice.address, 8000, 0);
      expect(await nvda.balanceOf(alice.address)).to.equal(8000);
    });

    it("refuses acceptOwnership while paused", async function () {
      await gifts.transferOwnership(bob.address);
      await gifts.pause();
      await expect(gifts.connect(bob).acceptOwnership()).to.be.revertedWithCustomError(gifts, "CannotAcceptWhilePaused");
      await gifts.unpause();
      await gifts.connect(bob).acceptOwnership();
      expect(await gifts.owner()).to.equal(bob.address);
    });

    it("refunds friends in proportion after a short claim, once the pool is closed", async function () {
      const a = await open(5, alice, [nvda]);
      await gifts.connect(bob).contribute(a.id, nvda.address, 6000, Z, H0, 0);
      await gifts.connect(carol).contribute(a.id, nvda.address, 4000, Z, H0, 0);
      await nvda.burnFrom(gifts.address, 5000); // 5000 left of 10000
      await setTime(a.unlockAt);
      await gifts.connect(alice).claim(a.id, [nvda.address], alice.address); // pays 5000 (fee 125), books 5000 more
      expect(await nvda.balanceOf(gifts.address)).to.equal(0);
      await gifts.connect(alice).close(a.id);
      await nvda.mint(gifts.address, 5000); // the balance comes back
      await gifts.connect(bob).withdraw(a.id, [nvda.address], bob.address);
      await gifts.connect(carol).withdraw(a.id, [nvda.address], carol.address);
      expect(await nvda.balanceOf(gifts.address)).to.be.lte(1);
    });
  });

  describe("payouts are capped at the real balance", function () {
    it("pays what is left instead of reverting when a shared token balance drops", async function () {
      const a = await open(5, alice, [nvda]);
      const b = await open(5, carol, [nvda]);
      await gifts.connect(bob).contribute(a.id, nvda.address, 5000, Z, H0, 0);
      await gifts.connect(dave).contribute(b.id, nvda.address, 5000, Z, H0, 0);
      await nvda.burnFrom(gifts.address, 1000); // balance 9000 against books of 10000
      await setTime(a.unlockAt);
      const before = await nvda.balanceOf(alice.address);
      await gifts.connect(alice).claim(a.id, [nvda.address], alice.address);
      expect(await nvda.balanceOf(alice.address)).to.equal(before.add(4875));
      const c0 = await nvda.balanceOf(carol.address);
      await expect(gifts.connect(carol).claim(b.id, [nvda.address], carol.address)).to.emit(gifts, "Claimed").withArgs(b.id, nvda.address, carol.address, 3900, 100);
      expect(await nvda.balanceOf(carol.address)).to.equal(c0.add(3900));
      expect(await nvda.balanceOf(gifts.address)).to.equal(0);
      // the short part stays on the books: when the balance recovers, the person claims the rest
      await nvda.mint(gifts.address, 1000);
      await expect(gifts.connect(carol).claim(b.id, [nvda.address], carol.address)).to.emit(gifts, "Claimed").withArgs(b.id, nvda.address, carol.address, 975, 25);
      await expect(gifts.connect(carol).claim(b.id, [nvda.address], carol.address)).to.be.revertedWithCustomError(gifts, "AlreadyClaimed");
    });

    it("keeps a friend's unpaid refund withdrawable after a short payout", async function () {
      const a = await open(5, alice, [nvda]);
      await gifts.connect(bob).contribute(a.id, nvda.address, 5000, Z, H0, 0);
      await gifts.connect(alice).close(a.id);
      await nvda.burnFrom(gifts.address, 3000); // 2000 left of 5000
      await gifts.connect(bob).withdraw(a.id, [nvda.address], bob.address);
      expect(await gifts.contributionOf(a.id, nvda.address, bob.address)).to.equal(3000);
      await nvda.mint(gifts.address, 3000);
      await gifts.connect(bob).withdraw(a.id, [nvda.address], bob.address);
      expect(await gifts.contributionOf(a.id, nvda.address, bob.address)).to.equal(0);
      expect(await nvda.balanceOf(gifts.address)).to.equal(0);
    });

    it("caps a refund the same way and reverts when nothing is left", async function () {
      const a = await open(5, alice, [nvda]);
      await gifts.connect(bob).contribute(a.id, nvda.address, 5000, Z, H0, 0);
      await gifts.connect(carol).contribute(a.id, nvda.address, 3000, Z, H0, 0);
      await gifts.connect(alice).close(a.id);
      await nvda.burnFrom(gifts.address, 6000); // 2000 left of 8000
      await gifts.connect(bob).withdraw(a.id, [nvda.address], bob.address);
      expect(await nvda.balanceOf(gifts.address)).to.equal(0);
      await expect(gifts.connect(carol).withdraw(a.id, [nvda.address], carol.address)).to.be.revertedWithCustomError(gifts, "NothingToWithdraw");
    });
  });

  describe("giftsOf and close after a partial claim", function () {
    it("lists every pool of a person, also after the unlock", async function () {
      const a = await open(5);
      await setTime(a.unlockAt);
      expect((await gifts.openGiftOf(alice.address))[0]).to.equal(false);
      const b = await open(30);
      const list = await gifts.giftsOf(alice.address);
      expect(list.map((x) => x.toNumber())).to.deep.equal([a.id, b.id]);
      expect((await gifts.giftsOf(bob.address)).length).to.equal(0);
    });

    it("lets the person close after claiming one token, so friends of the others get refunds", async function () {
      const { id, unlockAt } = await open(5);
      await gifts.connect(bob).contribute(id, nvda.address, 5000, Z, H0, 0);
      await gifts.connect(bob).contribute(id, aapl.address, 2000, Z, H0, 0);
      await setTime(unlockAt);
      await gifts.connect(alice).claim(id, [nvda.address], alice.address);
      await expect(gifts.connect(bob).close(id)).to.be.revertedWithCustomError(gifts, "NotRecipient");
      await expect(gifts.connect(alice).close(id)).to.emit(gifts, "Closed");
      await expect(gifts.connect(alice).claim(id, [aapl.address], alice.address)).to.be.revertedWithCustomError(gifts, "GiftNotOpen");
      await expect(gifts.connect(bob).withdraw(id, [nvda.address], bob.address)).to.be.revertedWithCustomError(gifts, "AlreadyClaimed");
      const a0 = await aapl.balanceOf(bob.address);
      await gifts.connect(bob).withdraw(id, [aapl.address], bob.address);
      expect(await aapl.balanceOf(bob.address)).to.equal(a0.add(2000));
      await expect(gifts.connect(alice).close(id)).to.be.revertedWithCustomError(gifts, "GiftNotOpen");
    });
  });

});
