//! AtomicRune Swap: hash-locked escrow for atomic swaps between Bitcoin and tokens on Solana.
//!
//! The escrow account IS the order. A maker locks `amount` of `mint` with a SHA-256 `hash`,
//! the sats they want on Bitcoin and the x-only pubkey the BTC must be locked to. A taker funds a
//! Bitcoin HTLC with the same hash. When the maker claims the BTC they reveal the preimage on
//! Bitcoin; the taker uses it to `claim` here. If nobody claims before `expiry`, the maker `refund`s.
//! No admin, no fees, no upgrade authority once deployed.
use anchor_lang::prelude::*;
use anchor_lang::solana_program::hash::hash as sha256;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer, CloseAccount};

declare_id!("5J3jasFCxC2VYransEAhNabPKiT7o9qZbQU4goGben5U");

pub const MIN_LOCK_SECS: i64 = 30 * 60;        // a lock must give the taker at least 30 minutes
pub const MAX_LOCK_SECS: i64 = 14 * 24 * 3600; // and expire within two weeks

#[program]
pub mod atomicrune_swap {
    use super::*;

    /// Lock tokens behind `hash` until `expiry` (unix seconds). The order terms (sats wanted, the
    /// maker's Bitcoin x-only key the HTLC must pay to, a short label) are stored for takers to read.
    pub fn lock(ctx: Context<Lock>, params: LockParams) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        require!(params.amount > 0, SwapError::ZeroAmount);
        require!(params.want_sats > 0, SwapError::ZeroAmount);
        require!(params.expiry >= now + MIN_LOCK_SECS, SwapError::ExpiryTooSoon);
        require!(params.expiry <= now + MAX_LOCK_SECS, SwapError::ExpiryTooFar);

        let e = &mut ctx.accounts.escrow;
        e.maker = ctx.accounts.maker.key();
        e.mint = ctx.accounts.mint.key();
        e.vault = ctx.accounts.vault.key();
        e.amount = params.amount;
        e.hash = params.hash;
        e.expiry = params.expiry;
        e.want_sats = params.want_sats;
        e.btc_xonly = params.btc_xonly;
        e.btc_csv_blocks = params.btc_csv_blocks;
        e.nonce = params.nonce;
        e.status = Status::Open as u8;
        e.created_at = now;
        e.taker = Pubkey::default();
        e.preimage = [0u8; 32];
        e.taker_btc_xonly = [0u8; 32];
        e.accepted_at = 0;
        e.bump = ctx.bumps.escrow;

        token::transfer(
            CpiContext::new(ctx.accounts.token_program.to_account_info(), Transfer {
                from: ctx.accounts.maker_token.to_account_info(),
                to: ctx.accounts.vault.to_account_info(),
                authority: ctx.accounts.maker.to_account_info(),
            }),
            params.amount,
        )?;
        emit!(Locked { escrow: e.key(), maker: e.maker, mint: e.mint, amount: e.amount, hash: e.hash, expiry: e.expiry, want_sats: e.want_sats });
        Ok(())
    }

    /// The taker commits to an open escrow by recording the Bitcoin x-only key their refund leaf will use.
    /// From here the HTLC address is fully determined by on-chain data, so both sides derive the same one.
    /// Only one taker per escrow; the maker can still refund after expiry if the taker never funds.
    pub fn accept(ctx: Context<Accept>, taker_btc_xonly: [u8; 32]) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let e = &mut ctx.accounts.escrow;
        require!(e.status == Status::Open as u8, SwapError::NotOpen);
        require!(now < e.expiry, SwapError::Expired);
        e.status = Status::Accepted as u8;
        e.taker = ctx.accounts.taker.key();
        e.taker_btc_xonly = taker_btc_xonly;
        e.accepted_at = now;
        emit!(Accepted { escrow: e.key(), taker: e.taker, taker_btc_xonly });
        Ok(())
    }

    /// Reveal the preimage and take the tokens. Anyone who knows the preimage may claim; the tokens
    /// go to the claimer's token account. The preimage is stored so watchers can read it on chain.
    pub fn claim(ctx: Context<Claim>, preimage: [u8; 32]) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let e = &mut ctx.accounts.escrow;
        require!(e.status == Status::Open as u8 || e.status == Status::Accepted as u8, SwapError::NotOpen);
        require!(now < e.expiry, SwapError::Expired);
        require!(sha256(&preimage).to_bytes() == e.hash, SwapError::WrongPreimage);

        let seeds: &[&[u8]] = &[b"escrow", e.maker.as_ref(), e.mint.as_ref(), &e.nonce.to_le_bytes(), &[e.bump]];
        let signer = &[seeds];
        token::transfer(
            CpiContext::new_with_signer(ctx.accounts.token_program.to_account_info(), Transfer {
                from: ctx.accounts.vault.to_account_info(),
                to: ctx.accounts.taker_token.to_account_info(),
                authority: e.to_account_info(),
            }, signer),
            e.amount,
        )?;
        token::close_account(CpiContext::new_with_signer(ctx.accounts.token_program.to_account_info(), CloseAccount {
            account: ctx.accounts.vault.to_account_info(),
            destination: ctx.accounts.maker.to_account_info(),
            authority: e.to_account_info(),
        }, signer))?;
        e.status = Status::Claimed as u8;
        e.taker = ctx.accounts.taker.key();
        e.preimage = preimage;
        emit!(Claimed { escrow: e.key(), taker: e.taker, preimage });
        Ok(())
    }

    /// After expiry the maker takes the tokens back. The escrow stays as a record (closed status).
    pub fn refund(ctx: Context<Refund>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let e = &mut ctx.accounts.escrow;
        require!(e.status == Status::Open as u8 || e.status == Status::Accepted as u8, SwapError::NotOpen);
        require!(now >= e.expiry, SwapError::NotExpired);
        let seeds: &[&[u8]] = &[b"escrow", e.maker.as_ref(), e.mint.as_ref(), &e.nonce.to_le_bytes(), &[e.bump]];
        let signer = &[seeds];
        token::transfer(
            CpiContext::new_with_signer(ctx.accounts.token_program.to_account_info(), Transfer {
                from: ctx.accounts.vault.to_account_info(),
                to: ctx.accounts.maker_token.to_account_info(),
                authority: e.to_account_info(),
            }, signer),
            e.amount,
        )?;
        token::close_account(CpiContext::new_with_signer(ctx.accounts.token_program.to_account_info(), CloseAccount {
            account: ctx.accounts.vault.to_account_info(),
            destination: ctx.accounts.maker.to_account_info(),
            authority: e.to_account_info(),
        }, signer))?;
        e.status = Status::Refunded as u8;
        emit!(Refunded { escrow: e.key() });
        Ok(())
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct LockParams {
    pub amount: u64,
    pub hash: [u8; 32],
    pub expiry: i64,
    pub want_sats: u64,
    pub btc_xonly: [u8; 32],
    pub btc_csv_blocks: u16,
    pub nonce: u64,
}

#[account]
pub struct Escrow {
    pub maker: Pubkey,
    pub mint: Pubkey,
    pub vault: Pubkey,
    pub taker: Pubkey,
    pub amount: u64,
    pub hash: [u8; 32],
    pub preimage: [u8; 32],
    pub expiry: i64,
    pub created_at: i64,
    pub want_sats: u64,
    pub btc_xonly: [u8; 32],
    pub btc_csv_blocks: u16,
    pub nonce: u64,
    pub status: u8,
    pub bump: u8,
    pub taker_btc_xonly: [u8; 32],
    pub accepted_at: i64,
}
impl Escrow { pub const SIZE: usize = 8 + 32 * 4 + 8 + 32 + 32 + 8 + 8 + 8 + 32 + 2 + 8 + 1 + 1 + 32 + 8; }

#[repr(u8)]
pub enum Status { Open = 0, Claimed = 1, Refunded = 2, Accepted = 3 }

#[derive(Accounts)]
#[instruction(params: LockParams)]
pub struct Lock<'info> {
    #[account(mut)]
    pub maker: Signer<'info>,
    pub mint: Account<'info, Mint>,
    #[account(mut, constraint = maker_token.mint == mint.key(), constraint = maker_token.owner == maker.key())]
    pub maker_token: Account<'info, TokenAccount>,
    #[account(init, payer = maker, space = Escrow::SIZE, seeds = [b"escrow", maker.key().as_ref(), mint.key().as_ref(), &params.nonce.to_le_bytes()], bump)]
    pub escrow: Account<'info, Escrow>,
    #[account(init, payer = maker, token::mint = mint, token::authority = escrow, seeds = [b"vault", escrow.key().as_ref()], bump)]
    pub vault: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
    pub rent: Sysvar<'info, Rent>,
}

#[derive(Accounts)]
pub struct Accept<'info> {
    pub taker: Signer<'info>,
    #[account(mut)]
    pub escrow: Account<'info, Escrow>,
}

#[derive(Accounts)]
pub struct Claim<'info> {
    #[account(mut)]
    pub taker: Signer<'info>,
    /// CHECK: receives the vault rent back; must be the escrow's maker
    #[account(mut, address = escrow.maker)]
    pub maker: UncheckedAccount<'info>,
    #[account(mut, has_one = maker, has_one = vault)]
    pub escrow: Account<'info, Escrow>,
    #[account(mut)]
    pub vault: Account<'info, TokenAccount>,
    #[account(mut, constraint = taker_token.mint == escrow.mint, constraint = taker_token.owner == taker.key())]
    pub taker_token: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct Refund<'info> {
    #[account(mut)]
    pub maker: Signer<'info>,
    #[account(mut, has_one = maker, has_one = vault)]
    pub escrow: Account<'info, Escrow>,
    #[account(mut)]
    pub vault: Account<'info, TokenAccount>,
    #[account(mut, constraint = maker_token.mint == escrow.mint, constraint = maker_token.owner == maker.key())]
    pub maker_token: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[event] pub struct Locked { pub escrow: Pubkey, pub maker: Pubkey, pub mint: Pubkey, pub amount: u64, pub hash: [u8; 32], pub expiry: i64, pub want_sats: u64 }
#[event] pub struct Accepted { pub escrow: Pubkey, pub taker: Pubkey, pub taker_btc_xonly: [u8; 32] }
#[event] pub struct Claimed { pub escrow: Pubkey, pub taker: Pubkey, pub preimage: [u8; 32] }
#[event] pub struct Refunded { pub escrow: Pubkey }

#[error_code]
pub enum SwapError {
    #[msg("amount must be positive")] ZeroAmount,
    #[msg("expiry must be at least 30 minutes away")] ExpiryTooSoon,
    #[msg("expiry must be within 14 days")] ExpiryTooFar,
    #[msg("escrow is not open")] NotOpen,
    #[msg("escrow has expired")] Expired,
    #[msg("escrow has not expired yet")] NotExpired,
    #[msg("sha256(preimage) does not match the hash")] WrongPreimage,
}
