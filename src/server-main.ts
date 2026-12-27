import { bindProfile, firstProfile, identify, ProfileError } from './data/account.ts'

// Never hydrate the shared, pre-account browser library into a signed-in profile.
async function boot() {
  try {
    await identify()
    if (!bindProfile(firstProfile!.scope)) return
    await import('./main.tsx')
  } catch (error) {
    if (error instanceof ProfileError && error.status === 401) {
      location.replace('/login')
      return
    }
    const root = document.getElementById('root')!
    const prompt = document.createElement('p')
    prompt.textContent = firstProfile ? '网页资源加载失败，请检查网络后重试。'
      : '暂时无法确认账号或读取服务器资料，请检查网络后重试。'
    const retry = document.createElement('button')
    retry.textContent = '重新加载'
    retry.onclick = () => location.reload()
    root.replaceChildren(prompt, retry)
  }
}
void boot()
