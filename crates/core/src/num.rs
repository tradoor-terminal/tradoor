//! `clamp` for floats, without its panic: the message it would print formats two
//! floats, which alone keeps all of the standard float printer in the wasm.

pub trait Within: Sized {
    fn within(self, low: Self, high: Self) -> Self;
}

macro_rules! within {
    ($t:ty) => {
        impl Within for $t {
            #[inline]
            fn within(self, low: Self, high: Self) -> Self {
                if self < low { low } else if self > high { high } else { self }
            }
        }
    };
}
within!(f32);
within!(f64);

/// The power of ten a positive number begins with: 3 of 1,500, -2 of 0.05. Told by comparing, right at the
/// powers themselves (and a rounding error under them), with no logarithm in the wasm for it.
pub fn magnitude(v: f64) -> i32 {
    let v = v * (1.0 + 1e-15);
    let mut n = 0;
    while n < 308 && 10f64.powi(n + 1) <= v {
        n += 1;
    }
    while n > -308 && 10f64.powi(n) > v {
        n -= 1;
    }
    n
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_magnitude_is_the_logarithm_rounded_down() {
        for n in -300..300 {
            assert_eq!(magnitude(10f64.powi(n)), n);
            assert_eq!(magnitude(10f64.powi(n) * 1.0001), n);
            assert_eq!(magnitude(10f64.powi(n) * 0.9999), n - 1);
        }
        for i in 1..100_000 {
            for v in [f64::from(i) * 0.37, 0.61 / f64::from(i), f64::from(i) * 1e-9] {
                assert_eq!(magnitude(v), v.log10().floor() as i32, "{v}");
                let v = 1.0 / f64::from(i + 1);
                assert_eq!(magnitude(1.0 / v), -v.log10().ceil() as i32, "{v}");
            }
        }
        assert_eq!((magnitude(f64::INFINITY), magnitude(0.0), magnitude(f64::NAN)), (308, -308, 0));
    }
}
