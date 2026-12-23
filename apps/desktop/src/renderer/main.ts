import { createApp } from 'vue';
import App from './App.vue';
import QuickCaptureApp from './QuickCaptureApp.vue';
import './styles.css';

const RootComponent =
  window.location.hash === '#quick-capture' ? QuickCaptureApp : App;

createApp(RootComponent).mount('#app');
