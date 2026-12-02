import { mount } from 'svelte';
import App from './cloud/App.svelte';
import './cloud/style.css';

mount(App, { target: document.getElementById('app')! });
