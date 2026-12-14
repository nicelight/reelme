import { mount } from 'svelte';
import App from './App.svelte';
import { cameraContext, type BoothCamera } from './camera-context';
import { BrowserCamera } from './browser-camera.svelte';
import './session/boothweb.css';

const camera: BoothCamera = { browser: () => new BrowserCamera() };
mount(App, { target: document.getElementById('app')!, context: new Map([[cameraContext, camera]]) });
