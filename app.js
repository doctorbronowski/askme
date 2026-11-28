import('./server/index.ts').catch((error) => {
  console.error('Unable to start application:', error)
  process.exit(1)
})
