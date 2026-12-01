import { TextureLoader,RepeatWrapping, Vector2 } from "three";
import { Fn,materialColor,texture } from "three/tsl";

export function createDamTexture(url: string) {
    const texture = new TextureLoader().load(url);
    return {
        texture
    }
}

export function createTextureNode(url: string,repeat:Vector2) {
    const {texture:colortexture} =createDamTexture(url);
    colortexture.repeat.copy(repeat);
    colortexture.wrapS=RepeatWrapping;
    colortexture.wrapT=RepeatWrapping;
    const colorNode=Fn(()=>{
        const color=texture(colortexture)
        return color
    })()
    return {
        colorNode,
        colortexture
    }
}