// 試験用: node --import でこの読み込み器を登録する
import {register} from 'node:module';
register('./loader.mjs', import.meta.url);
