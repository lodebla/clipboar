<template>
  <div class="not-found fullscreen text-center q-pa-md flex flex-center">
    <div>
      <div class="not-found-code" style="font-size: 30vh">
        404
      </div>

      <div class="not-found-message text-h2">
        Oops. Nothing here...
      </div>

      <q-btn
        class="q-mt-xl home-button"
        color="primary"
        unelevated
        to="/"
        label="Go Home"
        no-caps
      />
    </div>
  </div>
</template>

<style scoped>
.not-found {
  background: var(--cb-bg);
  color: var(--cb-text);
  font-family: var(--cb-font-body);
}

.not-found-code,
.not-found-message {
  font-family: var(--cb-font-display);
}

.not-found-message {
  color: var(--cb-text-muted);
}

.home-button {
  color: var(--cb-on-primary);
}
</style>
