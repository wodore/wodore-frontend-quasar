<script setup lang="ts">
import getImageUrl from '@services/imageService';
import { useAuthStore } from '@stores/auth-store';
const authStore = useAuthStore();

import { schemasWodore } from '@clients/index';
import track from '@services/analytics';

interface Props {
  hut?: schemasWodore['HutSchemaDetails'] | null;
  round?: boolean;
  flat?: boolean;
  background?: boolean;
  padding?: string;
  color?: string;
  target?: string;
}
const props = withDefaults(defineProps<Props>(), {
  round: true,
  flat: true,
  background: false,
  padding: 'xs',
  target: '_blank',
});
function trackSource(slug: string) {
  track('hut-source-' + props.hut?.slug, { slug: slug });
}

/** A source row's name for the tooltip and the button's accessible
 *  name: the organization's fullname, else its name, else its slug —
 *  geoplace-backed rows may carry neither fullname nor name (hut rows
 *  always carry both), and a button must never be nameless. */
function sourceLabel(ref: schemasWodore['OrganizationBaseSchema']): string {
  return ref.fullname || ref.name || ref.slug;
}
/** Row identity: one organization can be listed twice with different
 *  source ids (place-backed rows may also carry no name). */
function sourceKey(ref: schemasWodore['OrganizationBaseSchema']): string {
  return `${ref.slug}:${ref.source_id ?? ''}`;
}
</script>
<style lang="scss" scoped>
.content {
  border-radius: 8px;
  padding: 4px;
  //margin: 5px;
  //margin-bottom: 20px;
  width: fit-content;
  max-width: fit-content;
  background-color: rgba($white, 0.7) !important;
}
</style>
<template>
  <!-- <div v-if="hut" class="justify-start row" :class="{ content: background }"> -->
  <div v-if="hut" class="" :class="{ content: background }">
    <!-- Keyed by organization + source id: one organization can be listed
         twice with different source ids; place-backed rows may carry no
         name, so names would collide as keys -->
    <span :key="sourceKey(ref)" v-for="ref in props.hut?.sources" class="col">
      <q-btn
        :href="ref.link"
        :aria-label="sourceLabel(ref)"
        @click="trackSource(ref.slug)"
        @click.middle="trackSource(ref.slug)"
        :target="props.target"
        :flat="props.flat"
        :padding="props.padding"
        :round="props.round"
        :color="props.color"
        v-if="ref.public || authStore.isAdmin()"
      >
        <!--{{ ref.slug }}-->
        <img
          v-if="ref.logo"
          :style="{ height: $q.platform.is.mobile ? '24px' : '24px' }"
          :src="getImageUrl(ref.logo, { fit: true, size: '48x48', quality: 90 })"
        />
        <!-- geoplace-backed places: the contract omits an unset logo
             (hut rows always carry one) — a glyph keeps the link
             legible instead of a broken image -->
        <q-icon v-else name="wd-browser" size="24px" />
        <q-tooltip :hide-delay="150" :delay="150">
          <span>{{ sourceLabel(ref) }}</span
          ><br />
          <b>{{ ref.source_id }}</b>
          <!-- <br /> -->
          <!-- TODO: send id -->
          <!-- <span class="text-bold text-subtitle1">{{ ref.slug }}</span> -->
        </q-tooltip>
      </q-btn>
    </span>
  </div>
</template>
