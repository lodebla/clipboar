import { boot } from 'quasar/wrappers'

export default boot(async () => {
  if (process.env.MODE === 'spa') {
    await import('../mock/browser-api')
  }
})
