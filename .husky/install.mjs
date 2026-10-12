if (
  process.env.HUSKY === '0' ||
  process.env.NODE_ENV === 'production' ||
  process.env.CI
) {
  process.exit(0);
}

const husky = (await import('husky')).default;
const result = husky();
if (result) console.log(result);
