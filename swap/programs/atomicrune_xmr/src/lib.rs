//! AtomicRune XMR: point-locked escrow for atomic swaps between Monero and tokens on Solana.
//!
//! Monero has no script, so the whole lock lives here. The escrow stores two public points on
//! ed25519, the curve Monero signs with: `maker_point = k_m·G` and `taker_point = k_t·G`. The taker
//! pays XMR to the Monero address whose spend key is `k_m + k_t`; neither side can spend it alone.
//! `claim` hands the tokens to the taker only if it reveals `k_t`, which lets the maker sweep the XMR.
//! `refund` (after expiry) hands the tokens back to the maker only if it reveals `k_m`, which lets the
//! taker sweep the XMR back. Exactly one of the two scalars ever becomes public, so exactly one party
//! ends up with both halves. Monero never runs a line of code.
//!
//! This program sits beside `atomicrune_swap` (the sha256 lock for BTC and ZEC) and does not touch it.
//! No admin, no fees, no upgrade authority once finalised.
use anchor_lang::prelude::*;
use anchor_spl::token::{self, CloseAccount, Mint, Token, TokenAccount, Transfer};
use solana_curve25519::{edwards::{multiply_edwards, validate_edwards, PodEdwardsPoint}, scalar::PodScalar};

declare_id!("3qAdMKWuvbj7X4BbaP56Y5Px572yF71jgf8B9SAzkS4V");

#[cfg(not(feature = "short-lock"))]
pub const MIN_LOCK_SECS: i64 = 30 * 60;
/// Test builds only (`--features short-lock`): lets a test walk the refund path in seconds.
#[cfg(feature = "short-lock")]
pub const MIN_LOCK_SECS: i64 = 10;
pub const MAX_LOCK_SECS: i64 = 14 * 24 * 3600;
/// Compressed ed25519 basepoint, the same G Monero uses.
pub const BASEPOINT: [u8; 32] = [
    0x58, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66,
    0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66,
];

/// Field prime p = 2^255 - 19, little-endian: a compressed point must carry y < p, otherwise the
/// syscall still decodes it but no scalar can ever reproduce those exact bytes.
const P_LE: [u8; 32] = [
    0xed, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
    0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f,
];
/// On the curve (syscall) and canonically encoded (y < p).
fn good_point(point: &[u8; 32]) -> bool {
    let mut y = *point;
    y[31] &= 0x7f;
    let mut less = false;
    for i in (0..32).rev() {
        if y[i] != P_LE[i] { less = y[i] < P_LE[i]; break; }
    }
    less && validate_edwards(&PodEdwardsPoint(*point))
}

/// `scalar·G == point`, computed by the curve25519 syscall. A non-canonical scalar fails.
fn opens(scalar: &[u8; 32], point: &[u8; 32]) -> bool {
    match multiply_edwards(&PodScalar(*scalar), &PodEdwardsPoint(BASEPOINT)) {
        Some(p) => p.0 == *point,
        None => false,
    }
}

#[program]
pub mod atomicrune_xmr {
    use super::*;

    /// Lock tokens behind the maker's point until `expiry`. `want_piconero` is the XMR asked for
    /// (1 XMR = 1e12 piconero); `xmr_net` is 0 mainnet, 1 stagenet, 2 testnet, so the payment
    /// address is fully determined by chain data once a taker accepts.
    pub fn lock(ctx: Context<Lock>, params: LockParams) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        require!(params.amount > 0, SwapError::ZeroAmount);
        require!(params.want_piconero > 0, SwapError::ZeroAmount);
        require!(params.expiry >= now + MIN_LOCK_SECS, SwapError::ExpiryTooSoon);
        require!(params.expiry <= now + MAX_LOCK_SECS, SwapError::ExpiryTooFar);
        require!(params.xmr_net <= 2, SwapError::BadNetwork);
        require!(good_point(&params.maker_point), SwapError::BadPoint);

        let e = &mut ctx.accounts.escrow;
        e.maker = ctx.accounts.maker.key();
        e.mint = ctx.accounts.mint.key();
        e.vault = ctx.accounts.vault.key();
        e.taker = Pubkey::default();
        e.amount = params.amount;
        e.maker_point = params.maker_point;
        e.taker_point = [0u8; 32];
        e.maker_scalar = [0u8; 32];
        e.taker_scalar = [0u8; 32];
        e.expiry = params.expiry;
        e.created_at = now;
        e.accepted_at = 0;
        e.want_piconero = params.want_piconero;
        e.nonce = params.nonce;
        e.xmr_net = params.xmr_net;
        e.status = Status::Open as u8;
        e.bump = ctx.bumps.escrow;

        token::transfer(
            CpiContext::new(ctx.accounts.token_program.to_account_info(), Transfer {
                from: ctx.accounts.maker_token.to_account_info(),
                to: ctx.accounts.vault.to_account_info(),
                authority: ctx.accounts.maker.to_account_info(),
            }),
            params.amount,
        )?;
        emit!(Locked { escrow: e.key(), maker: e.maker, mint: e.mint, amount: e.amount, maker_point: e.maker_point, expiry: e.expiry, want_piconero: e.want_piconero });
        Ok(())
    }

    /// The taker commits by recording its point. From here the Monero address (spend key
    /// `maker_point + taker_point`, view key derived from both) is fixed by on-chain data.
    pub fn accept(ctx: Context<Accept>, taker_point: [u8; 32]) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let e = &mut ctx.accounts.escrow;
        require!(e.status == Status::Open as u8, SwapError::NotOpen);
        require!(now < e.expiry, SwapError::Expired);
        require!(good_point(&taker_point), SwapError::BadPoint);
        e.status = Status::Accepted as u8;
        e.taker = ctx.accounts.taker.key();
        e.taker_point = taker_point;
        e.accepted_at = now;
        emit!(Accepted { escrow: e.key(), taker: e.taker, taker_point });
        Ok(())
    }

    /// Reveal `k_t` and take the tokens. Only the taker that accepted may claim, and only with the
    /// scalar behind its own point: once it is on chain the maker holds `k_m + k_t` and sweeps the XMR.
    pub fn claim(ctx: Context<Claim>, taker_scalar: [u8; 32]) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let e = &mut ctx.accounts.escrow;
        require!(e.status == Status::Accepted as u8, SwapError::NotAccepted);
        require!(now < e.expiry, SwapError::Expired);
        require!(ctx.accounts.taker.key() == e.taker, SwapError::NotTaker);
        require!(opens(&taker_scalar, &e.taker_point), SwapError::WrongScalar);

        let seeds: &[&[u8]] = &[b"xmr", e.maker.as_ref(), e.mint.as_ref(), &e.nonce.to_le_bytes(), &[e.bump]];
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
        e.taker_scalar = taker_scalar;
        emit!(Claimed { escrow: e.key(), taker: e.taker, taker_scalar });
        Ok(())
    }

    /// After expiry the maker takes the tokens back, and must reveal `k_m` to do so: if a taker
    /// had paid, it now holds `k_m + k_t` and sweeps the XMR back. The escrow stays as a record.
    pub fn refund(ctx: Context<Refund>, maker_scalar: [u8; 32]) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let e = &mut ctx.accounts.escrow;
        require!(e.status == Status::Open as u8 || e.status == Status::Accepted as u8, SwapError::NotOpen);
        require!(now >= e.expiry, SwapError::NotExpired);
        require!(opens(&maker_scalar, &e.maker_point), SwapError::WrongScalar);

        let seeds: &[&[u8]] = &[b"xmr", e.maker.as_ref(), e.mint.as_ref(), &e.nonce.to_le_bytes(), &[e.bump]];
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
        e.maker_scalar = maker_scalar;
        emit!(Refunded { escrow: e.key(), maker_scalar });
        Ok(())
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct LockParams {
    pub amount: u64,
    pub maker_point: [u8; 32],
    pub expiry: i64,
    pub want_piconero: u64,
    pub xmr_net: u8,
    pub nonce: u64,
}

#[account]
pub struct Escrow {
    pub maker: Pubkey,
    pub mint: Pubkey,
    pub vault: Pubkey,
    pub taker: Pubkey,
    pub amount: u64,
    pub maker_point: [u8; 32],
    pub taker_point: [u8; 32],
    pub maker_scalar: [u8; 32],
    pub taker_scalar: [u8; 32],
    pub expiry: i64,
    pub created_at: i64,
    pub accepted_at: i64,
    pub want_piconero: u64,
    pub nonce: u64,
    pub xmr_net: u8,
    pub status: u8,
    pub bump: u8,
}
impl Escrow { pub const SIZE: usize = 8 + 32 * 4 + 8 + 32 * 4 + 8 * 5 + 3; }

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
    #[account(init, payer = maker, space = Escrow::SIZE, seeds = [b"xmr", maker.key().as_ref(), mint.key().as_ref(), &params.nonce.to_le_bytes()], bump)]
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

#[event] pub struct Locked { pub escrow: Pubkey, pub maker: Pubkey, pub mint: Pubkey, pub amount: u64, pub maker_point: [u8; 32], pub expiry: i64, pub want_piconero: u64 }
#[event] pub struct Accepted { pub escrow: Pubkey, pub taker: Pubkey, pub taker_point: [u8; 32] }
#[event] pub struct Claimed { pub escrow: Pubkey, pub taker: Pubkey, pub taker_scalar: [u8; 32] }
#[event] pub struct Refunded { pub escrow: Pubkey, pub maker_scalar: [u8; 32] }

#[error_code]
pub enum SwapError {
    #[msg("amount must be positive")] ZeroAmount,
    #[msg("expiry must be at least 30 minutes away")] ExpiryTooSoon,
    #[msg("expiry must be within 14 days")] ExpiryTooFar,
    #[msg("xmr_net must be 0 (mainnet), 1 (stagenet) or 2 (testnet)")] BadNetwork,
    #[msg("point is not a valid ed25519 point")] BadPoint,
    #[msg("escrow is not open")] NotOpen,
    #[msg("escrow has no taker yet")] NotAccepted,
    #[msg("only the taker that accepted may claim")] NotTaker,
    #[msg("escrow has expired")] Expired,
    #[msg("escrow has not expired yet")] NotExpired,
    #[msg("scalar·G does not match the stored point")] WrongScalar,
}
