import { RouteRecordRaw } from 'vue-router'

const routes: RouteRecordRaw[] = [
  {
    path: '/',
    component: () => import('layouts/MainLayout.vue'),
    children: [
      { path: '', component: () => import('pages/IndexPage.vue') },
      { path: 'settings', component: () => import('pages/SettingsPage.vue') }
    ]
  },

  // Electron overlay window: Preact Tooltip shell.
  { path: '/tooltip', component: () => import('pages/DesktopTooltipPage.vue') },
  // Electron Quick Armory HUD window.
  { path: '/armory', component: () => import('pages/DesktopArmoryPage.vue') },
  // Electron full Settings (desktop-backed, never the browser SettingsPage).
  { path: '/desktop-settings', component: () => import('pages/DesktopSettingsPage.vue') },
  // Electron first run: profile choice before start, then onboarding in Settings.
  { path: '/first-run', component: () => import('pages/FirstRunPage.vue') },
  { path: '/onboarding', component: () => import('pages/DesktopOnboardingPage.vue') },

  // Always leave this as last one,
  // but you can also remove it
  {
    path: '/:catchAll(.*)*',
    component: () => import('pages/ErrorNotFound.vue')
  }
]

export default routes
