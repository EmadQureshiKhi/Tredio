//! Fixed-point math on 18-decimal integers ("WAD", 1e18 is one) with explicit rounding, and the
//! attention-implied value of an Up token.
//!
//! No floats: every function is exact integer arithmetic, rounds in the direction its name says,
//! and returns `Overflow` instead of wrapping.
use anchor_lang::prelude::*;

use crate::error::TredioError;

pub const WAD: i128 = 1_000_000_000_000_000_000;
pub const UWAD: u128 = WAD as u128;
/// ln(2) in WAD.
const LN2: i128 = 693_147_180_559_945_309;

fn of<T>(v: Option<T>) -> Result<T> {
    v.ok_or_else(|| error!(TredioError::Overflow))
}

/// `a * b / d`, rounded down.
pub fn mul_div_floor(a: u128, b: u128, d: u128) -> Result<u128> {
    require!(d != 0, TredioError::Overflow);
    match a.checked_mul(b) {
        Some(p) => Ok(p / d),
        None => wide_mul_div(a, b, d, false),
    }
}

/// `a * b / d`, rounded up.
pub fn mul_div_ceil(a: u128, b: u128, d: u128) -> Result<u128> {
    require!(d != 0, TredioError::Overflow);
    match a.checked_mul(b) {
        Some(p) => Ok(p.div_ceil(d)),
        None => wide_mul_div(a, b, d, true),
    }
}

/// 256-bit intermediate product for when `a * b` does not fit in 128 bits.
fn wide_mul_div(a: u128, b: u128, d: u128, round_up: bool) -> Result<u128> {
    let m = u64::MAX as u128;
    let (a1, a0) = (a >> 64, a & m);
    let (b1, b0) = (b >> 64, b & m);
    let (p00, p01, p10, p11) = (a0 * b0, a0 * b1, a1 * b0, a1 * b1);
    let mid = (p00 >> 64) + (p01 & m) + (p10 & m);
    let lo = (p00 & m) | (mid << 64);
    let hi = p11 + (p01 >> 64) + (p10 >> 64) + (mid >> 64);
    require!(hi < d, TredioError::Overflow);
    let (mut q, mut r) = (0u128, hi);
    for i in (0..128).rev() {
        let carry = r >> 127;
        r = (r << 1) | ((lo >> i) & 1);
        q <<= 1;
        if carry == 1 || r >= d {
            r = r.wrapping_sub(d);
            q |= 1;
        }
    }
    if round_up && r != 0 {
        of(q.checked_add(1))
    } else {
        Ok(q)
    }
}

/// Integer square root, rounded down.
pub fn isqrt(x: u128) -> u128 {
    if x < 2 {
        return x;
    }
    let mut r = 1u128 << (128 - x.leading_zeros()).div_ceil(2);
    loop {
        let next = (r + x / r) / 2;
        if next >= r {
            return r;
        }
        r = next;
    }
}

/// e^x for `x` in WAD; 0 below about -41.4; `Overflow` above 47.
pub fn exp_wad(x: i128) -> Result<i128> {
    if x < -41_446_531_673_892_822_312 {
        return Ok(0);
    }
    require!(x <= 47 * WAD, TredioError::Overflow);
    let k = if x >= 0 { (x + LN2 / 2) / LN2 } else { (x - LN2 / 2) / LN2 };
    let r = x - k * LN2;
    let mut term = WAD;
    let mut sum = WAD;
    for n in 1..=24 {
        term = of(term.checked_mul(r))? / WAD / n;
        if term == 0 {
            break;
        }
        sum = of(sum.checked_add(term))?;
    }
    if k >= 0 {
        let v = of(sum.checked_shl(k as u32))?;
        require!(v >> k == sum, TredioError::Overflow);
        Ok(v)
    } else {
        Ok(sum >> (-k) as u32)
    }
}

/// ln(x) for `x` in WAD, `x > 0`.
pub fn ln_wad(x: i128) -> Result<i128> {
    require!(x > 0, TredioError::Overflow);
    let mut k: i128 = 0;
    let mut m = x;
    while m >= 2 * WAD {
        m >>= 1;
        k += 1;
    }
    while m < WAD {
        m <<= 1;
        k -= 1;
    }
    let z = (m - WAD) * WAD / (m + WAD);
    let z2 = z * z / WAD;
    let mut term = z;
    let mut sum = z;
    let mut n = 1i128;
    loop {
        term = term * z2 / WAD;
        n += 2;
        let add = term / n;
        if add == 0 {
            break;
        }
        sum += add;
    }
    Ok(k * LN2 + 2 * sum)
}

/// Standard normal CDF at `z` (WAD), Abramowitz and Stegun 7.1.26 (error below 1.5e-7).
pub fn norm_cdf(z: i128) -> Result<i128> {
    const P: i128 = 327_591_100_000_000_000;
    const A1: i128 = 254_829_592_000_000_000;
    const A2: i128 = -284_496_736_000_000_000;
    const A3: i128 = 1_421_413_741_000_000_000;
    const A4: i128 = -1_453_152_027_000_000_000;
    const A5: i128 = 1_061_405_429_000_000_000;
    const SQRT2: i128 = 1_414_213_562_373_095_049;
    const MAX_Z: i128 = 10 * WAD;
    if z >= MAX_Z {
        return Ok(WAD);
    }
    if z <= -MAX_Z {
        return Ok(0);
    }
    let a = z.abs();
    let t = WAD * WAD / (WAD + P * a / SQRT2);
    let mut s = A4 + t * A5 / WAD;
    s = A3 + t * s / WAD;
    s = A2 + t * s / WAD;
    s = A1 + t * s / WAD;
    let poly = t * s / WAD;
    let erf = (WAD - poly * exp_wad(-(a * a / WAD / 2))? / WAD).max(0);
    Ok(if z >= 0 { (WAD + erf) / 2 } else { (WAD - erf) / 2 })
}

/// Log-variance per second while the index moves: about 60% daily volatility (0.36 a day).
pub const VARIANCE_PER_SEC_WAD: u128 = 360_000_000_000_000_000 / 86_400;
/// Index changes per second: one every ten minutes.
pub const CHANGES_PER_SEC_WAD: u128 = UWAD / 600;
pub const MIN_PROBABILITY_WAD: u128 = 20_000_000_000_000_000;
pub const MAX_PROBABILITY_WAD: u128 = 980_000_000_000_000_000;

/// The probability (WAD) that Up wins: the index ends above its series' opening (ties go Down).
///
/// With probability q = exp(-lambda tau) the index does not change again before expiry, and Up
/// wins exactly when it is already above the opening; otherwise the index diffuses in log terms
/// with variance rate sigma^2 and Up wins with probability N(ln(I / I0) / (sigma sqrt(tau))).
/// Bounded to [0.02, 0.98]. Indexes carry 6 decimals.
pub fn up_probability_wad(index: u64, opening: u64, tau_secs: u64) -> Result<u128> {
    let above: u128 = if index > opening { UWAD } else { 0 };
    let p = if tau_secs == 0 {
        above
    } else {
        let decay = (CHANGES_PER_SEC_WAD * tau_secs as u128).min(46 * UWAD) as i128;
        let stay = exp_wad(-decay)? as u128;
        (stay * above + (UWAD - stay) * diffuse(index, opening, tau_secs)?) / UWAD
    };
    Ok(p.clamp(MIN_PROBABILITY_WAD, MAX_PROBABILITY_WAD))
}

/// The fair price of one Up token in USDC units (6 decimals).
pub fn fair_up_usdc(index: u64, opening: u64, tau_secs: u64) -> Result<u128> {
    Ok(up_probability_wad(index, opening, tau_secs)? / 1_000_000_000_000)
}

fn diffuse(index: u64, opening: u64, tau_secs: u64) -> Result<u128> {
    if opening == 0 {
        return Ok(if index == 0 { 0 } else { UWAD });
    }
    if index == 0 {
        return Ok(0);
    }
    let ratio = index as i128 * WAD / opening as i128;
    let x = ln_wad(ratio)?;
    let sd = isqrt(of(of(VARIANCE_PER_SEC_WAD.checked_mul(tau_secs as u128))?.checked_mul(UWAD))?) as i128;
    if sd == 0 {
        return Ok(if x > 0 { UWAD } else { 0 });
    }
    Ok(norm_cdf(of(x.checked_mul(WAD))? / sd)? as u128)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn f(x: i128) -> f64 {
        x as f64 / 1e18
    }

    #[test]
    fn mul_div_rounds_both_ways() {
        assert_eq!(mul_div_floor(10, 10, 3).unwrap(), 33);
        assert_eq!(mul_div_ceil(10, 10, 3).unwrap(), 34);
        assert_eq!(mul_div_ceil(9, 10, 3).unwrap(), 30);
        assert_eq!(mul_div_floor(1 << 127, 4, 8).unwrap(), 1 << 126);
        assert_eq!(mul_div_floor(u128::MAX, u128::MAX, u128::MAX).unwrap(), u128::MAX);
        assert!(mul_div_floor(u128::MAX, 2, 1).is_err());
        assert!(mul_div_floor(1, 1, 0).is_err());
    }

    #[test]
    fn sqrt_is_exact_floor() {
        for x in [0u128, 1, 2, 3, 4, 15, 16, 17, 1 << 100, u128::MAX] {
            let r = isqrt(x);
            assert!(r * r <= x);
            assert!((r + 1).checked_mul(r + 1).is_none_or(|s| s > x));
        }
    }

    #[test]
    fn exp_and_ln_match_floats() {
        for x in [-40.0f64, -10.0, -1.0, -0.5, 0.0, 0.1, 1.0, 2.5, 10.0, 40.0] {
            let got = f(exp_wad((x * 1e18) as i128).unwrap());
            assert!((got - x.exp()).abs() <= x.exp() * 1e-12 + 1e-17, "exp({x}) = {got}");
        }
        for x in [1e-12f64, 0.001, 0.5, 1.0, 1.5, 2.0, 100.0, 1e9] {
            let got = f(ln_wad((x * 1e18) as i128).unwrap());
            assert!((got - x.ln()).abs() < 1e-12, "ln({x}) = {got}");
        }
        assert!(exp_wad(48 * WAD).is_err());
        assert!(ln_wad(0).is_err());
    }

    #[test]
    fn norm_cdf_is_close() {
        for (z, want) in [(-3.0, 0.0013499), (-1.0, 0.1586553), (0.0, 0.5), (1.0, 0.8413447), (2.5, 0.9937903)] {
            let got = f(norm_cdf((z * 1e18) as i128).unwrap());
            assert!((got - want).abs() < 2e-7, "N({z}) = {got}");
        }
        assert_eq!(norm_cdf(11 * WAD).unwrap(), WAD);
        assert_eq!(norm_cdf(-11 * WAD).unwrap(), 0);
    }

    fn float_model(index: f64, opening: f64, tau: f64) -> f64 {
        let above = if index > opening { 1.0 } else { 0.0 };
        if tau == 0.0 {
            return above;
        }
        let stay = (-(tau / 600.0)).exp();
        let sd = (0.36 / 86_400.0 * tau).sqrt();
        let z = (index / opening).ln() / sd;
        let t = 1.0 / (1.0 + 0.3275911 * (z / std::f64::consts::SQRT_2).abs());
        let y = 1.0 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * (-(z * z) / 2.0).exp();
        let erf = if z >= 0.0 { y } else { -y };
        let n = 0.5 * (1.0 + erf);
        (stay * above + (1.0 - stay) * n).clamp(0.02, 0.98)
    }

    #[test]
    fn up_probability_matches_the_float_model() {
        for (i, o, tau) in
            [(50.0, 50.0, 3600.0), (55.0, 50.0, 3600.0), (45.0, 50.0, 86_400.0), (72.4, 60.0, 600.0), (10.0, 90.0, 86_400.0 * 7.0), (90.0, 10.0, 60.0)]
        {
            let got = up_probability_wad((i * 1e6) as u64, (o * 1e6) as u64, tau as u64).unwrap() as f64 / 1e18;
            let want = float_model(i, o, tau);
            assert!((got - want).abs() < 1e-6, "p({i},{o},{tau}) = {got}, want {want}");
        }
    }

    #[test]
    fn bounds_and_expiry() {
        assert_eq!(up_probability_wad(60_000_000, 50_000_000, 0).unwrap(), MAX_PROBABILITY_WAD);
        assert_eq!(up_probability_wad(50_000_000, 50_000_000, 0).unwrap(), MIN_PROBABILITY_WAD);
        assert_eq!(fair_up_usdc(60_000_000, 50_000_000, 0).unwrap(), 980_000);
        let mid = fair_up_usdc(50_000_000, 50_000_000, 86_400).unwrap();
        assert!((490_000..=510_000).contains(&mid), "at the money is near 0.5: {mid}");
    }
}
